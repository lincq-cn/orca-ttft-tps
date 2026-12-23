/**
 * Derives per-turn TTFT and output speed from Orca's own structured chat
 * journal (`agentSession.history`).
 *
 * Orca records each chat turn as a `turn` item with `requestedAt`, `startedAt`
 * and `completedAt`, plus message/tool-call items with `observedAt`. The first
 * token time is `turn.startedAt` (Orca sets it when the provider starts
 * streaming, which matches the first token timestamp). Orca does not persist a
 * per-request output token count, so output tokens are estimated locally from
 * the model-generated text (reasoning, assistant text and tool-call input).
 *
 * Metrics are computed for the final model step of the latest turn:
 * - TTFT = turn.startedAt - turn.requestedAt
 * - TPS  = estimated output tokens of the final step / (turn end - final step first token)
 *
 * Terminal-pane Claude Code sessions use the same RequestMetrics shape but
 * derive it from Claude Code's transcript instead (see claude-transcript.ts).
 */

export type RequestMetrics = {
  requestId: string
  sessionId: string | null
  agent: string | null
  model: string | null
  outputTokens: number
  estimated: boolean
  /** Overrides `estimated` for the token count wording (terminal transcripts use exact usage). */
  tokensEstimated?: boolean
  /** Overrides `estimated` for the `≈` speed marker. */
  tpsEstimated?: boolean
  /** Where the metrics came from; omitted means `chat`. */
  source?: 'chat' | 'terminal'
  ttftMs: number | null
  tps: number | null
  updatedAt: number
  blocks: number
  running: boolean
}

type Body = Record<string, unknown>

type Item = {
  itemId: string | null
  sequence: number
  observedAt: number
  body: Body
  turnScope: { kind: unknown; turnItemId: unknown } | null
}

type TurnInfo = {
  turnId: string | null
  body: Body
  item: Item | null
  requestedAt: number | null
  startedAt: number | null
  completedAt: number | null
  sortAt: number
}

type OutputItem = {
  tokens: number
  isToolCall: boolean
  observedAt: number
}

/** Below this generation window a tokens/s reading is noise, not a decode rate. */
export const MIN_GENERATION_MS = 100
/** Faster than this is a buffered burst or clock skew, not token decoding. */
export const MAX_TPS = 10_000

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  )
}

/**
 * Lightweight, model-agnostic token estimate.
 *
 * Orca's journal has no tokenizer and no per-request usage. This heuristic is
 * calibrated against Claude transcript usage (median estimate/actual ≈ 1.0):
 * Latin words cost about one token per 4.6 characters, CJK about 0.9 token per
 * character, punctuation and symbols about one token each. The result is an
 * estimate and is labelled as such in the status tooltip.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let tokens = 0
  let word = 0
  const flushWord = (): void => {
    if (word > 0) {
      tokens += Math.max(1, Math.round(word / 4.6))
      word = 0
    }
  }
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (isCjk(code)) {
      flushWord()
      tokens += code >= 0x3040 && code < 0x4e00 ? 0.6 : 0.9
    } else if (/[\p{L}\p{N}_]/u.test(char)) {
      word += 1
    } else if (/\s/.test(char)) {
      flushWord()
    } else {
      flushWord()
      tokens += 1
    }
  }
  flushWord()
  return Math.max(1, Math.round(tokens))
}

function isOutputBody(body: Body): boolean {
  if (body.kind === 'tool-call' || body.kind === 'reasoning') return true
  if (body.kind === 'message') {
    return body.role === 'assistant' || body.role === 'reasoning'
  }
  return false
}

function outputText(body: Body): string {
  if (body.kind === 'tool-call') {
    const name = typeof body.name === 'string' ? body.name : ''
    let input = ''
    if (body.input !== undefined) {
      try {
        input = JSON.stringify(body.input) ?? ''
      } catch {
        input = String(body.input)
      }
    }
    return `${name} ${input}`.trim()
  }
  const blocks = Array.isArray(body.blocks) ? body.blocks : null
  if (blocks) {
    const parts: string[] = []
    for (const block of blocks) {
      const record = asRecord(block)
      if (!record) continue
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.thinking === 'string') parts.push(record.thinking)
    }
    return parts.join('\n')
  }
  if (typeof body.text === 'string') return body.text
  return ''
}

function toOutputItem(item: Item): OutputItem {
  const text = outputText(item.body)
  return {
    tokens: text.length === 0 ? 0 : estimateTokens(text),
    isToolCall: item.body.kind === 'tool-call',
    observedAt: item.observedAt
  }
}

/**
 * Splits a turn's model output into provider-step segments. A reasoning or
 * assistant message following a tool-call starts a new provider request; two
 * tool calls in a row stay in the same step (parallel tool calls).
 */
function splitSteps(items: readonly OutputItem[]): OutputItem[][] {
  const steps: OutputItem[][] = []
  let current: OutputItem[] = []
  let hasToolCall = false
  for (const item of items) {
    if (!item.isToolCall && hasToolCall) {
      steps.push(current)
      current = []
      hasToolCall = false
    }
    current.push(item)
    if (item.isToolCall) hasToolCall = true
  }
  if (current.length > 0) steps.push(current)
  return steps
}

function parseItems(page: Body): Item[] {
  const raw = Array.isArray(page.items) ? page.items : []
  const items: Item[] = []
  for (const value of raw) {
    const record = asRecord(value)
    if (!record) continue
    const body = asRecord(record.body)
    if (!body) continue
    const observedAt = finiteNumber(record.observedAt)
    if (observedAt === null) continue
    const scope = asRecord(record.turnScope)
    items.push({
      itemId: nonEmptyString(record.itemId),
      sequence: finiteNumber(record.sequence) ?? items.length,
      observedAt,
      body,
      turnScope: scope ? { kind: scope.kind, turnItemId: scope.turnItemId } : null
    })
  }
  items.sort((a, b) => a.sequence - b.sequence)
  return items
}

/**
 * Reads the turn record carried by a journal item. Orca emits `kind: 'turn'`
 * items; older journals carry the same record in a `status` item's
 * `turnLifecycle` field.
 */
function turnBody(body: Body): Body | null {
  if (body.kind === 'turn') return body
  if (body.kind !== 'status') return null
  return asRecord(body.turnLifecycle)
}

function collectTurns(page: Body, items: readonly Item[]): TurnInfo[] {
  const turns = new Map<string, TurnInfo>()
  for (const item of items) {
    const body = turnBody(item.body)
    if (!body) continue
    const turnId = nonEmptyString(body.turnId)
    if (!turnId) continue
    turns.set(turnId, makeTurn(turnId, body, item))
  }
  const latestRecord = asRecord(asRecord(page.latestTurn)?.turn)
  if (latestRecord) {
    const turnId = nonEmptyString(latestRecord.turnId)
    if (turnId) {
      const existing = turns.get(turnId)
      const merged = existing ? { ...existing.body, ...latestRecord } : latestRecord
      const turn = makeTurn(turnId, merged, existing?.item ?? null)
      turn.sortAt = Number.MAX_SAFE_INTEGER
      turns.set(turnId, turn)
    }
  }
  return [...turns.values()].sort((a, b) => b.sortAt - a.sortAt)
}

function makeTurn(turnId: string, body: Body, item: Item | null): TurnInfo {
  const requestedAt = finiteNumber(body.requestedAt)
  const startedAt = finiteNumber(body.startedAt)
  const completedAt = finiteNumber(body.completedAt)
  return {
    turnId,
    body,
    item,
    requestedAt,
    startedAt,
    completedAt,
    sortAt: requestedAt ?? startedAt ?? item?.observedAt ?? 0
  }
}

function belongsByScope(item: Item, turnItemId: string | null, turnId: string | null): boolean {
  const scope = item.turnScope
  if (!scope || scope.kind !== 'turn') return false
  const scopeId = typeof scope.turnItemId === 'string' ? scope.turnItemId : ''
  if (turnItemId !== null && scopeId === turnItemId) return true
  if (turnId !== null) {
    if (scopeId === turnId || scopeId.includes(turnId)) return true
    const encoded = encodeURIComponent(turnId)
    if (encoded !== turnId && scopeId.includes(encoded)) return true
  }
  return false
}

function outputItemsForTurn(turn: TurnInfo, items: readonly Item[]): OutputItem[] {
  const turnItemId = turn.item?.itemId ?? null
  const matched: OutputItem[] = []
  for (const item of items) {
    if (!isOutputBody(item.body)) continue
    if (belongsByScope(item, turnItemId, turn.turnId)) matched.push(toOutputItem(item))
  }
  if (matched.length > 0) return matched
  // Fallback for journals with a different scope id scheme: items between this
  // turn item and the next turn item.
  if (!turn.item) return matched
  const start = turn.item.sequence
  let end = Number.POSITIVE_INFINITY
  for (const item of items) {
    if (turnBody(item.body) && item.sequence > start) {
      end = item.sequence
      break
    }
  }
  for (const item of items) {
    if (!isOutputBody(item.body)) continue
    if (item.sequence > start && item.sequence < end) matched.push(toOutputItem(item))
  }
  return matched
}

function exactOutputTokens(turn: TurnInfo): number | null {
  const used = asRecord(asRecord(turn.body.contextUsage)?.used)
  if (!used || used.kind !== 'estimate') return null
  const usage = asRecord(used.usage)
  const outputTokens = finiteNumber(usage?.outputTokens)
  return outputTokens !== null && outputTokens > 0 ? outputTokens : null
}

function computeTurnMetrics(
  turn: TurnInfo,
  output: readonly OutputItem[],
  now: number
): RequestMetrics | null {
  if (output.length === 0 && turn.startedAt === null) return null

  const firstTokenAt = turn.startedAt ?? output[0]?.observedAt ?? null
  const ttftMs =
    turn.requestedAt !== null && firstTokenAt !== null
      ? Math.max(0, Math.round(firstTokenAt - turn.requestedAt))
      : null

  const steps = splitSteps(output)
  const finalStep = steps[steps.length - 1] ?? []
  const running = turn.completedAt === null
  const endAt =
    turn.completedAt ??
    Math.max(now, ...finalStep.map((item) => item.observedAt), firstTokenAt ?? now)
  // A single-step turn starts decoding at turn.startedAt, which Orca records
  // from the provider's first token. Multi-step turns measure the final step
  // from the first item observed after the last tool result.
  const stepStart =
    steps.length <= 1 ? firstTokenAt : (finalStep[0]?.observedAt ?? firstTokenAt)

  let outputTokens = finalStep.reduce((sum, item) => sum + item.tokens, 0)
  let estimated = true
  if (steps.length <= 1) {
    const exact = exactOutputTokens(turn)
    if (exact !== null) {
      outputTokens = exact
      estimated = false
    }
  }

  let tps: number | null = null
  if (stepStart !== null && outputTokens > 0) {
    const generationMs = endAt - stepStart
    if (generationMs >= MIN_GENERATION_MS) {
      const raw = outputTokens / (generationMs / 1000)
      if (raw <= MAX_TPS) tps = raw
    }
  }

  const used = asRecord(asRecord(turn.body.contextUsage)?.used)
  const model = nonEmptyString(used?.model)

  return {
    requestId: turn.turnId ?? `turn-${Math.round(endAt)}`,
    sessionId: null,
    agent: null,
    model,
    outputTokens,
    estimated,
    ttftMs,
    tps,
    updatedAt: running ? now : endAt,
    blocks: finalStep.length,
    running
  }
}

export type HistoryContext = {
  sessionId?: string | null
  agent?: string | null
}

export class MetricsStore {
  private latestMetrics: RequestMetrics | null = null

  clear(): void {
    this.latestMetrics = null
  }

  latest(): RequestMetrics | null {
    return this.latestMetrics
  }

  /**
   * Feeds one `agentSession.history` page and returns the latest metrics.
   * While a new turn is still waiting for its first token, the previous turn's
   * metrics are kept so the status item does not blank out between turns.
   */
  ingestHistory(page: unknown, now: number, context?: HistoryContext): RequestMetrics | null {
    const record = asRecord(page)
    if (!record) {
      this.latestMetrics = null
      return null
    }
    const items = parseItems(record)
    const turns = collectTurns(record, items)
    let chosen: RequestMetrics | null = null
    for (const turn of turns) {
      const output = outputItemsForTurn(turn, items)
      const metrics = computeTurnMetrics(turn, output, now)
      if (metrics) {
        chosen = metrics
        break
      }
    }
    if (chosen && context) {
      chosen = {
        ...chosen,
        sessionId: context.sessionId ?? null,
        agent: context.agent ?? null
      }
    }
    this.latestMetrics = chosen
    return chosen
  }
}

const NBSP = ' '

/**
 * Fixed-width fields: the status bar re-lays out its items whenever the text
 * length changes, so a value going from `9 tps` to `158 tps` would make the
 * whole bar jitter. Padding with figure spaces keeps the width constant.
 */
function formatTtft(ms: number | null): string {
  if (ms === null) return `${NBSP.repeat(4)}—`
  // Under one second, milliseconds keep the precision the tenths format loses.
  if (ms < 999.5) return `${String(Math.max(0, Math.round(ms))).padStart(3, NBSP)}ms`
  // Round to one decimal first: 99.96 s must not become the 5-char "100.0".
  const tenths = Math.min(99_990, Math.round(ms / 100))
  const value = tenths < 1000 ? (tenths / 10).toFixed(1) : String(Math.round(tenths / 10))
  return `${value.padStart(4, NBSP)}s`
}

function formatTps(tps: number | null, estimated: boolean): string {
  if (tps === null) return `${NBSP.repeat(4)}— tps`
  const value = String(Math.min(9999, Math.round(tps))).padStart(4, NBSP)
  return `${estimated ? '≈' : NBSP}${value} tps`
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
  const estimated = metrics?.estimated ?? true
  const source = metrics?.source ?? 'chat'
  const tokensEstimated = metrics?.tokensEstimated ?? estimated
  const tpsEstimated = metrics?.tpsEstimated ?? estimated

  // English first, with a Chinese gloss so the tooltip works for both audiences;
  // the worker has no locale API, so the string carries both languages.
  let tooltipParts: string[]
  if (metrics) {
    const who =
      [metrics.agent, metrics.model].filter((part): part is string => Boolean(part)).join(' · ') ||
      (source === 'terminal' ? 'Orca terminal' : 'Orca chat')
    const tokenNote = tokensEstimated
      ? source === 'terminal'
        ? '估算：transcript 缺少 usage'
        : '估算：Orca 不暴露逐请求 token 数'
      : source === 'terminal'
        ? '来自 Claude Code 记录'
        : '输出 tokens'
    const tokenText = `${tokensEstimated ? '≈' : ''}${metrics.outputTokens} output tokens (${tokenNote})`
    const ttftText =
      ttftMs === null
        ? source === 'terminal'
          ? 'TTFT unavailable (首个响应块没有 thinking 耗时)'
          : 'TTFT unavailable (缺少请求开始时间)'
        : 'TTFT: request sent → first token (请求发出 → 首个 token)'
    const tpsText =
      tps === null
        ? 'TPS unavailable (生成耗时过短或输出为空)'
        : source === 'terminal'
          ? tpsEstimated
            ? 'TPS: output tokens / request→last block (近似，含首字等待)'
            : 'TPS: output tokens / decode time (输出 tokens / 解码耗时)'
          : `TPS: final step, ${estimated ? 'estimated ' : ''}output tokens / decode time (末步输出速度)`
    tooltipParts = [who, tokenText, ttftText, tpsText]
    if (metrics.running) tooltipParts.push('live (生成中)')
  } else {
    tooltipParts = ['Waiting for an Orca chat or terminal agent request (等待 Orca 对话或终端 Agent 请求)']
  }

  return {
    text: `TTFT ${formatTtft(ttftMs)} · ${formatTps(tps, tpsEstimated)}`,
    tooltip: tooltipParts.join(' · '),
    tone: metrics !== null && now - metrics.updatedAt < 15_000 ? 'accent' : 'neutral'
  }
}
