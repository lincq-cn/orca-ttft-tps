/**
 * Derives per-request TTFT and TPS from Claude Code's own JSONL transcript.
 *
 * Orca's structured journal only covers chat sessions. Terminal-pane agents
 * (Claude Code CLI started inside an Orca terminal) write a transcript at
 * `~/.claude/projects/<slug>/<providerSessionId>.jsonl` with one JSON object
 * per line. Two entry types carry what we need:
 *
 * - `api-request`: written when a provider request is sent, with `timestamp`
 *   (request start), `id`, and `params.model`.
 * - `assistant`: one entry per content block of the response. Each carries
 *   `requestRef` (the `api-request.id`), `apiBlockIndex`, `timestamp` (when
 *   that block finished streaming), `message.model`, `message.usage`
 *   (exact `output_tokens`), and `thinkingDurationMs` on the first thinking
 *   block.
 *
 * The first token arrives at `firstBlock.timestamp - thinkingDurationMs` when
 * the first block is a thinking block with a recorded duration:
 *
 * - TTFT = firstTokenAt - apiRequest.timestamp
 * - TPS  = output_tokens / (lastBlock.timestamp - firstTokenAt)
 *
 * Responses without a thinking duration (first block is text or tool_use)
 * have no recorded first-token time: TTFT is left null and TPS falls back to
 * the whole request window, marked as approximate (`tpsEstimated`).
 *
 * This module is pure: it only parses lines and computes metrics, so it can be
 * tested without touching the filesystem (see terminal.ts for file tailing).
 */

import { MAX_TPS, MIN_GENERATION_MS } from './metrics'
import type { RequestMetrics } from './metrics'

export type TranscriptMetricsContext = {
  sessionId?: string | null
  agent?: string | null
}

type TranscriptBlock = {
  timestamp: number
  thinkingDurationMs: number | null
  outputTokens: number | null
  model: string | null
}

type TranscriptRequest = {
  id: string
  requestAt: number | null
  model: string | null
  blocks: Map<number, TranscriptBlock>
}

/** Only the newest requests matter; older ones are evicted to bound memory. */
const MAX_REQUESTS = 16
/** Cheap pre-filter so large non-request lines (blobs, shapes) skip JSON.parse. */
const RELEVANT_ENTRY = /"type"\s*:\s*"(?:api-request|assistant)"/

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseTimestamp(value: unknown): number | null {
  const text = nonEmptyString(value)
  if (!text) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function computeRequestMetrics(
  request: TranscriptRequest,
  context?: TranscriptMetricsContext
): RequestMetrics | null {
  const blocks = [...request.blocks.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, block]) => block)
  const first = blocks[0]
  const last = blocks[blocks.length - 1]
  if (!first || !last) return null

  let outputTokens = 0
  let tokensKnown = false
  for (const block of blocks) {
    if (block.outputTokens !== null) {
      outputTokens = block.outputTokens
      tokensKnown = true
      break
    }
  }

  const firstDuration = first.thinkingDurationMs
  const hasFirstTokenTiming = firstDuration !== null
  const firstTokenAt = firstDuration !== null ? first.timestamp - firstDuration : null
  const ttftMs =
    request.requestAt !== null && firstTokenAt !== null
      ? Math.max(0, Math.round(firstTokenAt - request.requestAt))
      : null

  const generationStart = firstTokenAt ?? request.requestAt
  let tps: number | null = null
  if (generationStart !== null && outputTokens > 0) {
    const generationMs = last.timestamp - generationStart
    if (generationMs >= MIN_GENERATION_MS) {
      const raw = outputTokens / (generationMs / 1000)
      if (raw <= MAX_TPS) tps = raw
    }
  }

  const tokensEstimated = !tokensKnown
  const tpsEstimated = !hasFirstTokenTiming
  const model = blocks.find((block) => block.model !== null)?.model ?? request.model ?? null

  return {
    requestId: request.id,
    sessionId: context?.sessionId ?? null,
    agent: context?.agent ?? null,
    model,
    outputTokens,
    estimated: tokensEstimated || tpsEstimated,
    tokensEstimated,
    tpsEstimated,
    source: 'terminal',
    ttftMs,
    tps,
    updatedAt: last.timestamp,
    blocks: blocks.length,
    running: false
  }
}

/**
 * Incrementally folds Claude Code transcript lines into per-request records.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export class ClaudeTranscriptParser {
  private readonly requests = new Map<string, TranscriptRequest>()
  private order: string[] = []

  clear(): void {
    this.requests.clear()
    this.order = []
  }

  /** Feeds one JSONL line; unrelated or malformed lines are ignored. */
  ingestLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed || !RELEVANT_ENTRY.test(trimmed)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    const entry = asRecord(parsed)
    if (!entry) return
    if (entry.type === 'api-request') this.ingestRequest(entry)
    else if (entry.type === 'assistant') this.ingestAssistant(entry)
  }

  private ingestRequest(entry: Record<string, unknown>): void {
    const id = nonEmptyString(entry.id)
    if (!id) return
    const params = asRecord(entry.params)
    const requestAt = parseTimestamp(entry.timestamp)
    const model = nonEmptyString(params?.model)
    const existing = this.requests.get(id)
    if (existing) {
      existing.requestAt = requestAt ?? existing.requestAt
      existing.model = model ?? existing.model
      return
    }
    this.requests.set(id, { id, requestAt, model, blocks: new Map() })
    this.order.push(id)
    while (this.order.length > MAX_REQUESTS) {
      const evicted = this.order.shift()
      if (evicted !== undefined) this.requests.delete(evicted)
    }
  }

  private ingestAssistant(entry: Record<string, unknown>): void {
    const requestRef = nonEmptyString(entry.requestRef)
    if (!requestRef) return
    const request = this.requests.get(requestRef)
    if (!request) return
    const timestamp = parseTimestamp(entry.timestamp)
    if (timestamp === null) return
    const message = asRecord(entry.message)
    const usage = asRecord(message?.usage)
    const outputTokens = finiteNumber(usage?.output_tokens)
    const thinkingDurationMs = finiteNumber(entry.thinkingDurationMs)
    const blockIndex = finiteNumber(entry.apiBlockIndex) ?? request.blocks.size
    request.blocks.set(blockIndex, {
      timestamp,
      thinkingDurationMs:
        thinkingDurationMs !== null && thinkingDurationMs >= 0 ? thinkingDurationMs : null,
      outputTokens: outputTokens !== null && outputTokens >= 0 ? outputTokens : null,
      model: nonEmptyString(message?.model)
    })
  }

  /**
   * Metrics for the newest request that has at least one response block. A
   * request still waiting for its first block is skipped, so the previous
   * request stays visible between turns.
   */
  latestMetrics(context?: TranscriptMetricsContext): RequestMetrics | null {
    for (let index = this.order.length - 1; index >= 0; index--) {
      const request = this.requests.get(this.order[index])
      if (request && request.blocks.size > 0) return computeRequestMetrics(request, context)
    }
    return null
  }
}
