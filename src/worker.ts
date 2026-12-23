import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ChatSessionLocator,
  clampStatusBarText,
  clampStatusBarTooltip,
  parseAgentList
} from './compat'
import type { AgentRow, RuntimeResponse } from './compat'
import { MetricsStore, formatStatus } from './metrics'
import type { RequestMetrics } from './metrics'
import { ClaudeTranscriptSource } from './terminal'

export { parseAgentList, parseSessionTabs } from './compat'
export type { AgentRow, RuntimeResponse } from './compat'
export { parseHostAgents } from './terminal'

const STATUS_ID = 'ttft-tps'
const POLL_MS = 1000
const RPC_TIMEOUT_MS = 5000
const HISTORY_LIMIT = 80
const RUNTIME_FILE = 'orca-runtime.json'
const LOCAL_TRANSPORT_KINDS = new Set(['unix', 'named-pipe', 'pipe', 'windows-pipe'])

export type RuntimeTransport = {
  kind: string
  endpoint: string
}

export type RuntimeMetadata = {
  authToken: string
  transports?: RuntimeTransport[]
  transport?: RuntimeTransport
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseTransport(value: unknown): RuntimeTransport | null {
  const record = asRecord(value)
  if (!record) return null
  const kind = nonEmptyString(record.kind)
  const endpoint = nonEmptyString(record.endpoint)
  if (!kind || !endpoint) return null
  return { kind, endpoint }
}

export function parseRuntimeMetadata(text: string): RuntimeMetadata | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const record = asRecord(parsed)
  if (!record) return null
  const authToken = nonEmptyString(record.authToken)
  if (!authToken) return null
  const transports: RuntimeTransport[] = []
  if (Array.isArray(record.transports)) {
    for (const value of record.transports) {
      const transport = parseTransport(value)
      if (transport) transports.push(transport)
    }
  }
  const legacy = parseTransport(record.transport)
  return {
    authToken,
    transports,
    ...(legacy ? { transport: legacy } : {})
  }
}

/**
 * Picks a local IPC transport (unix socket on macOS/Linux, named pipe on
 * Windows). WebSocket transports are skipped because Orca's local websocket
 * requires the E2EE pairing handshake, which a plugin cannot perform.
 */
export function selectLocalTransport(metadata: RuntimeMetadata): RuntimeTransport | null {
  const all = [
    ...(metadata.transports ?? []),
    ...(metadata.transport ? [metadata.transport] : [])
  ]
  const byKind = all.find((transport) => LOCAL_TRANSPORT_KINDS.has(transport.kind.toLowerCase()))
  if (byKind) return byKind
  return all.find((transport) => transport.endpoint.startsWith('/') || transport.endpoint.startsWith('\\\\')) ?? null
}

export function runtimeMetadataCandidates(
  platform: string,
  env: Record<string, string | undefined>,
  home: string
): string[] {
  const explicit = nonEmptyString(env.ORCA_USER_DATA_PATH)
  if (explicit) return [join(explicit, RUNTIME_FILE)]
  if (platform === 'win32') {
    const appData = nonEmptyString(env.APPDATA) ?? join(home, 'AppData', 'Roaming')
    return unique([join(appData, 'Orca', RUNTIME_FILE), join(appData, 'orca', RUNTIME_FILE)])
  }
  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    return unique([join(appSupport, 'orca', RUNTIME_FILE), join(appSupport, 'Orca', RUNTIME_FILE)])
  }
  const configHome = nonEmptyString(env.XDG_CONFIG_HOME) ?? join(home, '.config')
  return unique([join(configHome, 'orca', RUNTIME_FILE), join(configHome, 'Orca', RUNTIME_FILE)])
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)]
}

/**
 * Sends one newline-delimited JSON request to Orca's local runtime socket and
 * waits for the reply with the matching id. The id must be a string: numeric
 * ids are rejected by the runtime.
 */
export function sendRuntimeRequest(
  endpoint: string,
  authToken: string,
  method: string,
  params: unknown,
  timeoutMs = RPC_TIMEOUT_MS
): Promise<RuntimeResponse> {
  return new Promise((resolve, reject) => {
    const id = `ttft-tps-${Date.now()}-${Math.random().toString(16).slice(2)}`
    let settled = false
    let buffer = ''
    const socket = createConnection(endpoint)
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      try {
        socket.destroy()
      } catch {
        // The socket may already be closed.
      }
      callback()
    }
    const timeout = setTimeout(() => {
      finish(() => reject(new Error(`Orca runtime RPC timeout: ${method}`)))
    }, timeoutMs)
    socket.on('connect', () => {
      try {
        socket.write(`${JSON.stringify({ id, authToken, method, params })}\n`)
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))))
      }
    })
    socket.on('data', (chunk: unknown) => {
      if (typeof chunk === 'string') buffer += chunk
      else if (chunk instanceof Uint8Array) buffer += new TextDecoder().decode(chunk)
      else buffer += String(chunk)
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        const record = asRecord(parsed)
        if (!record) continue
        if (record.id === id || String(record.id) === id) {
          finish(() => resolve(record as RuntimeResponse))
          return
        }
      }
    })
    socket.on('error', (error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    })
    socket.on('close', () => {
      finish(() => reject(new Error(`Orca runtime connection closed before reply: ${method}`)))
    })
  })
}

export class RuntimeClient {
  private readonly candidates: () => string[]
  private readonly onInvalidate: (() => void) | undefined
  private cached: { endpoint: string; authToken: string } | null = null

  constructor(candidates?: () => string[], onInvalidate?: () => void) {
    this.candidates =
      candidates ?? (() => runtimeMetadataCandidates(process.platform, process.env, homedir()))
    this.onInvalidate = onInvalidate
  }

  invalidate(): void {
    this.cached = null
    this.onInvalidate?.()
  }

  private async target(): Promise<{ endpoint: string; authToken: string }> {
    if (this.cached) return this.cached
    let lastError: unknown = null
    for (const path of this.candidates()) {
      try {
        const text = await readFile(path, 'utf8')
        const metadata = parseRuntimeMetadata(text)
        if (!metadata) continue
        const transport = selectLocalTransport(metadata)
        if (!transport) continue
        this.cached = { endpoint: transport.endpoint, authToken: metadata.authToken }
        return this.cached
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(
      `Orca runtime metadata unavailable (未找到 Orca runtime): ${
        lastError instanceof Error ? lastError.message : 'not found'
      }`
    )
  }

  async call(method: string, params: unknown, timeoutMs = RPC_TIMEOUT_MS): Promise<RuntimeResponse> {
    const target = await this.target()
    try {
      return await sendRuntimeRequest(target.endpoint, target.authToken, method, params, timeoutMs)
    } catch (error) {
      this.invalidate()
      throw error
    }
  }
}

/**
 * Stable identity for a followed session across chat and terminal kinds.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function sessionKey(agent: Pick<AgentRow, 'id' | 'kind'>): string {
  return `${agent.kind ?? 'unknown'}:${agent.id}`
}

function pickNewest(
  candidates: readonly AgentRow[],
  matchCurrent: (agent: AgentRow) => boolean
): AgentRow | null {
  if (candidates.length === 0) return null
  const working = candidates.filter((agent) => agent.state === 'working')
  const pool = working.length > 0 ? working : candidates
  let best = pool[0]
  for (const agent of pool) {
    const diff = (agent.updatedAt ?? 0) - (best.updatedAt ?? 0)
    if (diff > 0 || (diff === 0 && matchCurrent(agent))) best = agent
  }
  const existing = pool.find(matchCurrent)
  // Between two actively working sessions, keep the followed one unless the
  // other has clearly newer activity, so parallel work does not make the
  // status bar flip back and forth.
  if (
    existing &&
    existing.state === 'working' &&
    best.state === 'working' &&
    (existing.updatedAt ?? 0) >= (best.updatedAt ?? 0) - 1500
  ) {
    return existing
  }
  return best
}

/**
 * Picks the Orca chat session to report on: the working chat with the newest
 * activity, otherwise the chat with the newest activity. Terminal sessions are
 * ignored because Orca's structured journal only covers chat sessions.
 */
export function pickChatSession(agents: readonly AgentRow[], current: string | null): AgentRow | null {
  const chats = agents.filter((agent) => agent.kind === 'chat')
  return pickNewest(chats, (agent) => current !== null && agent.id === current)
}

/**
 * Picks the session to report on across chat and terminal agents: the working
 * session with the newest activity, otherwise the session with the newest
 * activity. `currentKey` comes from `sessionKey` so a chat and a terminal
 * session with the same id cannot be confused.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function pickAgentSession(
  agents: readonly AgentRow[],
  currentKey: string | null
): AgentRow | null {
  const candidates = agents.filter(
    (agent) => agent.kind === 'chat' || agent.kind === 'terminal'
  )
  return pickNewest(candidates, (agent) => currentKey !== null && sessionKey(agent) === currentKey)
}

let timer: ReturnType<typeof setInterval> | undefined
let client: RuntimeClient | null = null
let locator = new ChatSessionLocator()
let terminalSource = new ClaudeTranscriptSource()
let store = new MetricsStore()
let currentKey: string | null = null
let currentSessionId: string | null = null
let currentAgent: string | null = null
let lastSignature = ''
let lastError = ''
let lastTerminalError = ''
let polling = false

async function publish(orca: OrcaWorkerApi, metrics: RequestMetrics | null): Promise<void> {
  const status = formatStatus(metrics, Date.now())
  // Orca rejects text over 64 or tooltip over 256 characters with invalid_params.
  const text = clampStatusBarText(status.text)
  const tooltip = clampStatusBarTooltip(status.tooltip)
  const signature = `${text}|${tooltip}|${status.tone}`
  if (signature === lastSignature) return
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_ID,
      text,
      tooltip,
      tone: status.tone,
      visible: true
    })
  } catch (error) {
    lastSignature = ''
    throw error
  }
  lastSignature = signature
}

async function pollOnce(orca: OrcaWorkerApi, runtime: RuntimeClient): Promise<void> {
  // agent.list also returns terminal rows keyed by Orca session id; those are
  // not the provider session ids agents.list exposes, so keep chat rows only.
  const chatRows = (await locator.list(runtime)).filter((row) => row.kind === 'chat')
  let terminalRows: AgentRow[] = []
  try {
    terminalRows = await terminalSource.list(orca)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message !== lastTerminalError) {
      lastTerminalError = message
      orca.log(`ttft-tps: terminal agent discovery failed: ${message}`)
    }
  }
  const chosen = pickAgentSession([...chatRows, ...terminalRows], currentKey)
  if (!chosen) {
    currentKey = null
    currentSessionId = null
    currentAgent = null
    store.clear()
    terminalSource.reset()
    await publish(orca, null)
    return
  }
  const key = sessionKey(chosen)
  if (key !== currentKey) {
    orca.log(
      `ttft-tps: following Orca ${chosen.kind === 'terminal' ? 'terminal' : 'chat'} session ${chosen.id}${
        chosen.agent ? ` (${chosen.agent})` : ''
      }`
    )
    currentKey = key
    currentSessionId = chosen.id
    currentAgent = chosen.agent
    store.clear()
    terminalSource.reset()
  }
  if (chosen.kind === 'terminal') {
    const metrics = await terminalSource.poll(chosen.id, {
      sessionId: chosen.id,
      agent: chosen.agent ?? currentAgent
    })
    await publish(orca, metrics)
    return
  }
  const historyResponse = await runtime.call('agentSession.history', {
    sessionId: chosen.id,
    direction: 'tail',
    limit: HISTORY_LIMIT
  })
  if (historyResponse.ok !== true) {
    const message = historyResponse.error?.message ?? 'Orca runtime agentSession.history failed'
    if (/not_found|unknown|identity_required|no_such/i.test(message)) {
      currentKey = null
      currentSessionId = null
      currentAgent = null
      store.clear()
    }
    throw new Error(message)
  }
  const result = asRecord(historyResponse.result)
  const page = asRecord(result?.page) ?? result
  const metrics = store.ingestHistory(page, Date.now(), {
    sessionId: chosen.id,
    agent: chosen.agent ?? currentAgent
  })
  await publish(orca, metrics)
}

async function poll(orca: OrcaWorkerApi): Promise<void> {
  if (polling || !client) return
  polling = true
  try {
    await pollOnce(orca, client)
  } finally {
    polling = false
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const report = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    if (message !== lastError) {
      lastError = message
      orca.log(`ttft-tps: ${message}`)
    }
  }
  locator = new ChatSessionLocator()
  terminalSource = new ClaudeTranscriptSource()
  client = new RuntimeClient(undefined, () => locator.reset())
  store = new MetricsStore()
  currentKey = null
  currentSessionId = null
  currentAgent = null
  lastSignature = ''
  lastError = ''
  lastTerminalError = ''
  polling = false

  const refresh = (): void => {
    void poll(orca).catch(async (error) => {
      report(error)
      if (lastSignature === '') await publish(orca, null).catch(() => {})
    })
  }
  orca.events.on('agent.status.changed', refresh)
  refresh()
  timer = setInterval(refresh, POLL_MS)
}

export function deactivate(): void {
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  client = null
  locator = new ChatSessionLocator()
  terminalSource.reset()
  store.clear()
  currentKey = null
  currentSessionId = null
  currentAgent = null
  lastSignature = ''
  lastError = ''
  lastTerminalError = ''
  polling = false
}
