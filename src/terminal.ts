/**
 * Terminal-pane agent support: discovers Claude Code sessions running in Orca
 * terminals and feeds their JSONL transcript into ClaudeTranscriptParser.
 *
 * Discovery uses the worker host API `agents.list` (host API 1.2+, the
 * `sessionId` field since host API 1.8 / Orca 1.4.280+). The transcript path
 * is looked up under `<configDir>/projects/<slug>/<sessionId>.jsonl`, where
 * configDir is `CLAUDE_CONFIG_DIR` or `~/.claude`; Claude Code does not expose
 * the slug, so the project directory is found by scanning.
 *
 * Orca internals (last-status.db, claude-agent-views.json) are deliberately
 * not read: the host API is the stable contract. Other terminal agents
 * (Codex, Pi, ...) are ignored until a parser for their transcript exists.
 */

import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ClaudeTranscriptParser } from './claude-transcript'
import type { AgentRow } from './compat'
import type { RequestMetrics } from './metrics'

/** Terminal agents whose transcripts this plugin can read. */
const SUPPORTED_TERMINAL_AGENTS = new Set(['claude'])
/** First bytes read from the end of a transcript; covers the latest requests. */
const INITIAL_WINDOW_BYTES = 1024 * 1024
/** How long a missing transcript stays cached as missing before re-scanning. */
const NEGATIVE_CACHE_MS = 2000
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Reads an `agents.list` host result into AgentRow rows. Only agents that
 * report a provider `sessionId` are kept; older Orca releases omit it, which
 * simply leaves terminal sessions undiscovered on those releases.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function parseHostAgents(result: unknown): AgentRow[] {
  const record = asRecord(result)
  const raw = record && Array.isArray(record.agents) ? record.agents : []
  const rows: AgentRow[] = []
  for (const value of raw) {
    const agent = asRecord(value)
    if (!agent) continue
    const sessionId = nonEmptyString(agent.sessionId)
    if (!sessionId) continue
    rows.push({
      id: sessionId,
      kind: 'terminal',
      agent: nonEmptyString(agent.agent),
      state: nonEmptyString(agent.state),
      worktreeId: null,
      title: nonEmptyString(agent.title),
      updatedAt: finiteNumber(agent.stateStartedAt),
      paneKey: null
    })
  }
  return rows
}

/**
 * Maps provider session ids to Claude Code transcript files, caching hits.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export class ClaudeTranscriptLocator {
  private readonly root: string
  private readonly negativeTtlMs: number
  private readonly paths = new Map<string, string>()
  private readonly misses = new Map<string, number>()

  constructor(options?: { configDir?: string; negativeTtlMs?: number }) {
    const envDir = nonEmptyString(process.env.CLAUDE_CONFIG_DIR)
    const configDir = options?.configDir ?? envDir ?? join(homedir(), '.claude')
    this.root = join(configDir, 'projects')
    this.negativeTtlMs = options?.negativeTtlMs ?? NEGATIVE_CACHE_MS
  }

  forget(sessionId: string): void {
    this.paths.delete(sessionId)
    this.misses.delete(sessionId)
  }

  async find(sessionId: string, now = Date.now()): Promise<string | null> {
    if (!SAFE_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') return null
    const cached = this.paths.get(sessionId)
    if (cached) return cached
    const missedAt = this.misses.get(sessionId)
    if (missedAt !== undefined && now - missedAt < this.negativeTtlMs) return null
    const path = await this.scan(sessionId)
    if (path) {
      this.paths.set(sessionId, path)
      this.misses.delete(sessionId)
      return path
    }
    this.misses.set(sessionId, now)
    return null
  }

  private async scan(sessionId: string): Promise<string | null> {
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch {
      return null
    }
    const fileName = `${sessionId}.jsonl`
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(this.root, entry.name, fileName)
      try {
        const info = await stat(candidate)
        if (info.isFile()) return candidate
      } catch {
        // Not in this project directory.
      }
    }
    return null
  }
}

/**
 * Tails a transcript file incrementally: the first read starts near the end
 * of the file (on a line boundary), later reads only fetch appended bytes.
 * Incomplete trailing lines are buffered until their newline arrives.
 */
export class TranscriptTail {
  private path: string | null = null
  private offset = 0
  private initialized = false
  private discardFirstLine = false
  private partial = ''
  private decoder = new TextDecoder('utf-8')

  reset(): void {
    this.path = null
    this.offset = 0
    this.initialized = false
    this.discardFirstLine = false
    this.partial = ''
    this.decoder = new TextDecoder('utf-8')
  }

  async read(
    path: string,
    onLine: (line: string) => void,
    onReset?: () => void
  ): Promise<void> {
    if (this.path !== path) {
      this.reset()
      this.path = path
    }
    const info = await stat(path)
    const size = info.size
    if (this.initialized && size < this.offset) {
      // The file was truncated or replaced: start over.
      this.initialized = false
      this.discardFirstLine = false
      this.partial = ''
      this.decoder = new TextDecoder('utf-8')
      onReset?.()
    }
    if (!this.initialized) {
      const start = Math.max(0, size - INITIAL_WINDOW_BYTES)
      this.offset = start
      this.discardFirstLine = start > 0
      this.initialized = true
    }
    if (size <= this.offset) return

    const start = this.offset
    const length = size - start
    const handle = await open(path, 'r')
    let bytes: Uint8Array
    try {
      const buffer = new Uint8Array(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
        if (bytesRead <= 0) break
        filled += bytesRead
      }
      this.offset = start + filled
      bytes = buffer.subarray(0, filled)
    } finally {
      await handle.close()
    }

    let text = this.decoder.decode(bytes, { stream: true })
    if (this.discardFirstLine) {
      const newline = text.indexOf('\n')
      if (newline < 0) return
      text = text.slice(newline + 1)
      this.discardFirstLine = false
    }
    if (this.partial) {
      text = this.partial + text
      this.partial = ''
    }
    const lastNewline = text.lastIndexOf('\n')
    if (lastNewline < 0) {
      this.partial = text
      return
    }
    const complete = text.slice(0, lastNewline)
    this.partial = text.slice(lastNewline + 1)
    for (const line of complete.split('\n')) {
      if (line) onLine(line)
    }
  }
}

/**
 * Follows one Claude Code terminal session at a time: lists Orca terminal
 * agents, locates their transcripts, tails the chosen one and returns its
 * latest request metrics.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export class ClaudeTranscriptSource {
  private readonly locator: ClaudeTranscriptLocator
  private readonly parser = new ClaudeTranscriptParser()
  private readonly tail = new TranscriptTail()
  private activePath: string | null = null

  constructor(options?: { configDir?: string; negativeTtlMs?: number }) {
    this.locator = new ClaudeTranscriptLocator(options)
  }

  reset(): void {
    this.parser.clear()
    this.tail.reset()
    this.activePath = null
  }

  /** Lists terminal sessions that have a readable Claude transcript. */
  async list(orca: OrcaWorkerApi): Promise<AgentRow[]> {
    const result = await orca.host.call('agents.list', {})
    const rows: AgentRow[] = []
    for (const row of parseHostAgents(result)) {
      if (!row.agent || !SUPPORTED_TERMINAL_AGENTS.has(row.agent)) continue
      if (await this.locator.find(row.id)) rows.push(row)
    }
    return rows
  }

  /** Tails the session transcript and returns its latest completed request. */
  async poll(
    sessionId: string,
    context: { sessionId: string; agent: string | null }
  ): Promise<RequestMetrics | null> {
    const path = await this.locator.find(sessionId)
    if (!path) return null
    if (this.activePath !== path) {
      this.parser.clear()
      this.tail.reset()
      this.activePath = path
    }
    try {
      await this.tail.read(
        path,
        (line) => this.parser.ingestLine(line),
        () => this.parser.clear()
      )
    } catch {
      this.locator.forget(sessionId)
      this.reset()
      return null
    }
    return this.parser.latestMetrics(context)
  }
}
