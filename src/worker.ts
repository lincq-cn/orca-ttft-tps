import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { MetricsStore, formatStatus, splitLines } from './metrics'

const STATUS_ID = 'ttft-tps'
const POLL_MS = 1000
/** On first sight only the tail is read; transcripts can be hundreds of MB. */
const TAIL_BYTES = 1024 * 1024
/** Hide metrics for sessions that stopped writing this long ago. */
const IDLE_MS = 5 * 60 * 1000
/** A freshly started chat may not have written its transcript yet. */
const LOOKUP_RETRY_MS = 2000
/** Keep asking the host for the workspace's agent until a session appears. */
const AGENTS_RETRY_MS = 3000

type Transcript = {
  path: string
  mtimeMs: number
  size: number
}

type Tail = Transcript & {
  offset: number
  carry: string
}

let timer: ReturnType<typeof setInterval> | undefined
let tail: Tail | null = null
let store = new MetricsStore()
let lastSignature = ''
let lastError = ''

/** The focused Orca workspace, and the Claude session shown inside it. */
let workspaceId: string | null = null
let sessionId: string | null = null
let sessionPath: string | null = null
let lastLookupAt = 0
let lastAgentsAt = 0
/** A workspace on another Orca host cannot be queried from this one. */
let agentsUnavailable = false
/**
 * The focused workspace lives on another Orca host (or cannot be addressed at
 * all): its transcripts are not on this machine, so the status item is hidden
 * instead of showing an empty `—`.
 */
let unreachable = false
/** Signature marker for the hidden state; never collides with a rendered status. */
const HIDDEN = 'hidden'

export default function activate(orca: OrcaWorkerApi): void {
  const report = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    if (message !== lastError) {
      lastError = message
      orca.log(`ttft-tps: ${message}`)
    }
  }

  orca.events.on('workspace.changed', (payload) => {
    const context = payload.context
    const next = context?.workspaceId ?? null
    if (next !== workspaceId) {
      orca.log(`ttft-tps: workspace ${next ?? 'none'}`)
      workspaceId = next
      agentsUnavailable = false
      unreachable = false
      switchSession(null)
      if (next !== null) {
        void detectRemote(orca, next, context?.displayName ?? '', context?.branch ?? '').catch(report)
      }
    }
    void refreshAgents(orca).catch(report)
  })

  orca.events.on('agent.status.changed', (payload) => {
    if (unreachable) return
    if (workspaceId === null) workspaceId = payload.workspaceId ?? null
    if (workspaceId !== null && payload.workspaceId !== null && payload.workspaceId !== workspaceId) {
      return
    }
    // An agent event may mean the host can address this workspace again.
    agentsUnavailable = false
    if (!payload.sessionId) return
    // A finished agent keeps the chat visible; a busy one is what the user is watching.
    if (payload.state === 'done' && sessionId !== null) return
    if (payload.sessionId !== sessionId) {
      orca.log(`ttft-tps: following session ${payload.sessionId}`)
      switchSession(payload.sessionId)
    }
  })

  const run = (): void => {
    void poll(orca).catch(report)
  }
  run()
  timer = setInterval(run, POLL_MS)
}

export function deactivate(): void {
  if (timer !== undefined) clearInterval(timer)
  timer = undefined
  tail = null
  store = new MetricsStore()
  lastSignature = ''
  lastError = ''
  workspaceId = null
  sessionId = null
  sessionPath = null
  lastLookupAt = 0
  lastAgentsAt = 0
  agentsUnavailable = false
  unreachable = false
}

function switchSession(next: string | null): void {
  sessionId = next
  sessionPath = null
  lastLookupAt = 0
  tail = null
  store = new MetricsStore()
}

async function poll(orca: OrcaWorkerApi): Promise<void> {
  if (unreachable) {
    await publish(orca, null)
    return
  }
  const root = join(homedir(), '.claude', 'projects')
  const now = Date.now()
  const target = await resolveTranscript(orca, root, now)
  if (!target) {
    if (tail !== null) {
      tail = null
      store = new MetricsStore()
    }
    await publish(orca, null)
    return
  }

  if (!tail || tail.path !== target.path || target.size < tail.offset) {
    await seed(target)
  } else if (target.size > tail.offset) {
    const chunk = await readRange(target.path, tail.offset, target.size)
    tail.offset = target.size
    ingest(new TextDecoder().decode(chunk))
  }

  if (tail !== null) tail.mtimeMs = target.mtimeMs
  await publish(orca, target.mtimeMs)
}

/**
 * Follows the Claude session of the focused workspace. Before Orca reports a
 * workspace (first moments after startup) the newest transcript is used.
 */
async function resolveTranscript(
  orca: OrcaWorkerApi,
  root: string,
  now: number
): Promise<Transcript | null> {
  if (workspaceId === null) return newestTranscript(root)

  if (sessionId === null) {
    if (now - lastAgentsAt >= AGENTS_RETRY_MS) {
      lastAgentsAt = now
      await refreshAgents(orca)
    }
    return null
  }

  if (sessionPath !== null) {
    try {
      const info = await stat(sessionPath)
      return { path: sessionPath, mtimeMs: info.mtimeMs, size: info.size }
    } catch {
      sessionPath = null
    }
  }

  if (now - lastLookupAt < LOOKUP_RETRY_MS) return null
  lastLookupAt = now
  sessionPath = await findSessionFile(root, sessionId)
  if (sessionPath === null) return null
  try {
    const info = await stat(sessionPath)
    return { path: sessionPath, mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    sessionPath = null
    return null
  }
}

/**
 * Asks the host which machine the focused workspace lives on. A remote
 * workspace keeps its Claude transcript on that machine, so nothing can be
 * shown here; the status item is hidden until a local workspace is focused.
 */
async function detectRemote(
  orca: OrcaWorkerApi,
  id: string,
  name: string,
  branch: string
): Promise<void> {
  let remote: boolean
  try {
    const { workspaces } = await orca.host.call('workspace.list', undefined)
    remote = hostIsRemote(workspaces, id, name, branch)
  } catch {
    // Host API without workspace.list: keep following the session as before.
    return
  }
  if (workspaceId !== id || remote === unreachable) return
  unreachable = remote
  agentsUnavailable = false
  switchSession(null)
  await publish(orca, null)
}

export type WorkspaceRow = {
  id: string
  name?: string | null
  branch?: string | null
  hostId: string | null
}

/** True when every row matching the focused workspace lives on another host. */
export function hostIsRemote(
  rows: readonly WorkspaceRow[],
  id: string,
  name: string,
  branch: string
): boolean {
  const byId = rows.find((row) => row.id === id)
  // The focused context may name a worktree by identity rather than by the id
  // `workspace.list` gives it, so fall back to name + branch.
  const matches = byId
    ? [byId]
    : rows.filter(
        (row) => row.name === name && (row.branch ?? '') === (branch ?? '')
      )
  if (matches.length === 0) return false
  return matches.every((row) => row.hostId !== null && row.hostId !== 'local')
}

async function refreshAgents(orca: OrcaWorkerApi): Promise<void> {
  if (workspaceId === null || agentsUnavailable || unreachable) return
  lastAgentsAt = Date.now()
  let agents: AgentLike[]
  try {
    ;({ agents } = await orca.host.call('agents.list', { workspaceId }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // A workspace on another Orca host: stop retrying until something changes.
    if (/selector_not_found|no workspace/i.test(message)) {
      agentsUnavailable = true
      if (!unreachable) {
        unreachable = true
        switchSession(null)
      }
    }
    throw error
  }
  const chosen = await pickAgentSession(agents)
  if (chosen === null) {
    if (sessionId !== null) switchSession(null)
    return
  }
  if (chosen !== sessionId) {
    orca.log(
      `ttft-tps: agents ${agents
        .map((agent) => `${agent.agent ?? '?'}:${agent.state}:${agent.sessionId?.slice(0, 8) ?? '-'}`)
        .join(', ')}`
    )
    orca.log(`ttft-tps: following session ${chosen}`)
    switchSession(chosen)
  }
}

export type AgentLike = {
  agent?: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
}

type TranscriptLookup = (sessionId: string) => Promise<string | null>

/** The session the person is most likely looking at: busy first, then newest. */
export async function pickAgentSession(
  agents: readonly AgentLike[],
  lookup: TranscriptLookup = defaultLookup
): Promise<string | null> {
  const withSession = agents.filter(
    (agent): agent is AgentLike & { sessionId: string } => typeof agent.sessionId === 'string'
  )
  if (withSession.length === 0) return null
  withSession.sort((a, b) => rank(b) - rank(a))

  // A terminal can have a session id before its transcript exists (a brand-new
  // chat); prefer a session that already has one, so an empty background
  // terminal does not blank the number.
  for (const agent of withSession) {
    if (await lookup(agent.sessionId)) return agent.sessionId
  }
  return withSession[0].sessionId
}

function defaultLookup(sessionId: string): Promise<string | null> {
  return findSessionFile(join(homedir(), '.claude', 'projects'), sessionId)
}

function rank(agent: AgentLike): number {
  const stateScore = agent.state === 'working' ? 3 : agent.state === 'done' ? 1 : 2
  return stateScore * 1e15 + agent.stateStartedAt
}

async function seed(target: Transcript): Promise<void> {
  const start = Math.max(0, target.size - TAIL_BYTES)
  const chunk = await readRange(target.path, start, target.size)
  let text = new TextDecoder().decode(chunk)
  if (start > 0) {
    // The tail may begin mid-line; drop that fragment.
    const newline = text.indexOf('\n')
    text = newline === -1 ? '' : text.slice(newline + 1)
  }
  store = new MetricsStore()
  tail = { path: target.path, mtimeMs: target.mtimeMs, size: target.size, offset: target.size, carry: '' }
  ingest(text)
}

function ingest(text: string): void {
  if (!tail) return
  const { lines, carry } = splitLines(text, tail.carry)
  tail.carry = carry
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      store.ingest(JSON.parse(trimmed))
    } catch {
      // A malformed line must not stop the tail.
    }
  }
}

async function publish(orca: OrcaWorkerApi, mtimeMs: number | null): Promise<void> {
  if (unreachable) {
    if (lastSignature === HIDDEN) return
    lastSignature = HIDDEN
    await orca.host.call('statusBar.update', { id: STATUS_ID, visible: false })
    return
  }
  const now = Date.now()
  // A followed session keeps showing its last request; only the global fallback
  // goes blank once nothing has been written for a while.
  const idle =
    workspaceId === null && mtimeMs !== null && now - mtimeMs > IDLE_MS
  const status = formatStatus(idle ? null : store.latest(), now)
  const signature = `${status.text}|${status.tooltip}|${status.tone}|shown`
  if (signature === lastSignature) return
  lastSignature = signature
  await orca.host.call('statusBar.update', {
    id: STATUS_ID,
    text: status.text,
    tooltip: status.tooltip,
    tone: status.tone,
    visible: true
  })
}

/** Finds `~/.claude/projects/<project>/<sessionId>.jsonl`. */
async function findSessionFile(root: string, id: string): Promise<string | null> {
  let dirs: string[]
  try {
    dirs = await readdir(root)
  } catch {
    return null
  }
  const file = `${id}.jsonl`
  for (const dir of dirs) {
    const path = join(root, dir, file)
    try {
      await stat(path)
      return path
    } catch {
      // Not in this project folder.
    }
  }
  return null
}

async function newestTranscript(root: string): Promise<Transcript | null> {
  let dirs: string[]
  try {
    dirs = await readdir(root)
  } catch {
    return null
  }

  let best: Transcript | null = null
  await Promise.all(
    dirs.map(async (dir) => {
      let files: string[]
      try {
        files = await readdir(join(root, dir))
      } catch {
        return
      }
      await Promise.all(
        files
          .filter((file) => file.endsWith('.jsonl'))
          .map(async (file) => {
            const path = join(root, dir, file)
            try {
              const info = await stat(path)
              if (!best || info.mtimeMs > best.mtimeMs) {
                best = { path, mtimeMs: info.mtimeMs, size: info.size }
              }
            } catch {
              // The session may be removed between readdir and stat.
            }
          })
      )
    })
  )
  return best
}

async function readRange(path: string, start: number, end: number): Promise<Uint8Array> {
  const length = Math.max(0, end - start)
  if (length === 0) return new Uint8Array(0)
  const handle = await open(path, 'r')
  try {
    const buffer = new Uint8Array(length)
    let read = 0
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, start + read)
      if (bytesRead <= 0) break
      read += bytesRead
    }
    return buffer.subarray(0, read)
  } finally {
    await handle.close()
  }
}
