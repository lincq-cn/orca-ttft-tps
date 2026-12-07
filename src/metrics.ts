/**
 * Derives per-request TTFT and tokens/s from Claude Code transcript entries.
 *
 * Claude Code writes an `api-request` entry when a request is sent, and one
 * `assistant` entry per content block when that block finishes. A thinking
 * block carries `thinkingDurationMs`, so the first token's arrival time is
 * `block.timestamp - thinkingDurationMs`. Without a thinking block the first
 * token time is not recoverable, and TTFT is reported as null.
 */

export type RequestMetrics = {
  requestId: string
  sentAt: number
  model: string | null
  outputTokens: number
  ttftMs: number | null
  tps: number | null
  updatedAt: number
  blocks: number
}

type Block = {
  index: number
  endAt: number
  thinkingMs: number | null
  outputTokens: number
  model: string | null
}

type RequestState = {
  id: string
  sentAt: number | null
  blocks: Map<number, Block>
}

const MAX_REQUESTS = 80

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function timestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export class MetricsStore {
  private requests = new Map<string, RequestState>()
  private order: string[] = []

  clear(): void {
    this.requests.clear()
    this.order = []
  }

  /** Feeds one parsed transcript entry. Unknown entry types are ignored. */
  ingest(entry: unknown): void {
    const record = asRecord(entry)
    if (!record) return

    if (record.type === 'api-request') {
      const id = typeof record.id === 'string' ? record.id : null
      const sentAt = timestampMs(record.timestamp)
      if (!id || sentAt === null) return
      const state = this.requestState(id)
      state.sentAt = sentAt
      return
    }

    if (record.type !== 'assistant') return
    if (record.isSidechain === true) return

    const requestId = typeof record.requestRef === 'string' ? record.requestRef : null
    const endAt = timestampMs(record.timestamp)
    const index = finiteNumber(record.apiBlockIndex)
    if (!requestId || endAt === null || index === null) return

    const message = asRecord(record.message)
    const usage = asRecord(message?.usage)
    const outputTokens = finiteNumber(usage?.output_tokens) ?? 0
    const model = typeof message?.model === 'string' ? message.model : null

    const state = this.requestState(requestId)
    state.blocks.set(index, {
      index,
      endAt,
      thinkingMs: finiteNumber(record.thinkingDurationMs),
      outputTokens,
      model
    })
  }

  /** The newest request that has at least one finished block. */
  latest(): RequestMetrics | null {
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const state = this.requests.get(this.order[i])
      if (!state || state.sentAt === null || state.blocks.size === 0) continue

      const blocks = [...state.blocks.values()].sort((a, b) => a.index - b.index)
      const first = blocks[0]
      const endAt = Math.max(...blocks.map((block) => block.endAt))
      const outputTokens = Math.max(...blocks.map((block) => block.outputTokens))
      const firstTokenAt = first.thinkingMs === null ? null : first.endAt - first.thinkingMs
      const ttftMs = firstTokenAt === null ? null : Math.max(0, Math.round(firstTokenAt - state.sentAt))
      const generationMs = firstTokenAt === null ? 0 : endAt - firstTokenAt
      const tps =
        firstTokenAt !== null && generationMs > 0 && outputTokens > 0
          ? outputTokens / (generationMs / 1000)
          : null

      return {
        requestId: state.id,
        sentAt: state.sentAt,
        model: first.model,
        outputTokens,
        ttftMs,
        tps,
        updatedAt: endAt,
        blocks: blocks.length
      }
    }
    return null
  }

  private requestState(id: string): RequestState {
    let state = this.requests.get(id)
    if (!state) {
      state = { id, sentAt: null, blocks: new Map() }
      this.requests.set(id, state)
      this.order.push(id)
      while (this.order.length > MAX_REQUESTS) {
        const oldest = this.order.shift()
        if (oldest) this.requests.delete(oldest)
      }
    }
    return state
  }
}

/** Splits appended text into complete lines, keeping the unfinished tail. */
export function splitLines(text: string, carry: string): { lines: string[]; carry: string } {
  const combined = carry + text
  const lines = combined.split('\n')
  const tail = lines.pop() ?? ''
  return { lines, carry: tail }
}

const NBSP = ' '

/**
 * Fixed-width fields: the status bar re-lays out its items whenever the text
 * length changes, so a value going from `9 tps` to `158 tps` would make the
 * whole bar jitter. Padding with figure spaces keeps the width constant.
 */
function formatTtft(ms: number | null): string {
  if (ms === null) return `${NBSP.repeat(4)}—`
  // Round to one decimal first: 99.96 s must not become the 5-char "100.0".
  const tenths = Math.min(99_990, Math.round(ms / 100))
  const value = tenths < 1000 ? (tenths / 10).toFixed(1) : String(Math.round(tenths / 10))
  return `${value.padStart(4, NBSP)}s`
}

function formatTps(tps: number | null): string {
  if (tps === null) return `${NBSP.repeat(3)}— tps`
  return `${String(Math.min(9999, Math.round(tps))).padStart(4, NBSP)} tps`
}

export type StatusText = {
  text: string
  tooltip: string
  tone: 'neutral' | 'accent'
}

/** Builds the status bar label; `now` is used only for the freshness tone. */
export function formatStatus(metrics: RequestMetrics | null, now: number): StatusText {
  const ttftMs = metrics?.ttftMs ?? null
  const tps = metrics?.tps ?? null

  // English first, with a Chinese gloss so the tooltip works for both audiences;
  // the worker has no locale API, so the string carries both languages.
  const tooltipParts = metrics
    ? [
        metrics.model ?? 'Claude Code',
        `${metrics.outputTokens} output tokens (输出 tokens)`,
        ttftMs === null
          ? 'TTFT unavailable without a thinking block (无 thinking，TTFT 不可测)'
          : 'request sent → first token (请求发出 → 首个 token)'
      ]
    : ['Waiting for a Claude Code request (等待 Claude Code 请求)']

  return {
    text: `TTFT ${formatTtft(ttftMs)} · ${formatTps(tps)}`,
    tooltip: tooltipParts.join(' · '),
    tone: metrics !== null && now - metrics.updatedAt < 15_000 ? 'accent' : 'neutral'
  }
}
