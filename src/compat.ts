/**
 * Orca runtime compatibility layer.
 *
 * Every version-dependent runtime detail lives in this file, so retiring an
 * old Orca release is a local edit: delete that release's strategy (and its
 * tests) and drop its row from the table below.
 *
 * | Orca version     | Chat session discovery                  |
 * | ---------------- | --------------------------------------- |
 * | >= 1.4.262       | `agent.list` RPC                        |
 * | 1.4.248–1.4.261  | `session.tabs.listAll` (open chat tabs) |
 *
 * Shared by every supported release (>= 1.4.248):
 * - `agentSession.history` returns turn items to local socket callers; legacy
 *   `status` items carrying `turnLifecycle` are still accepted by the metrics
 *   reader (see `turnBody` in metrics.ts).
 * - `statusBar.update` accepts at most 64 characters of text and 256 of tooltip.
 */

export const MIN_ORCA_VERSION = '1.4.248'
export const STATUS_TEXT_MAX_LENGTH = 64
export const STATUS_TOOLTIP_MAX_LENGTH = 256

export type RuntimeResponse = {
  id?: unknown
  ok?: boolean
  result?: unknown
  error?: { code?: string; message?: string }
}

export type AgentRow = {
  id: string
  kind: string | null
  agent: string | null
  state: string | null
  worktreeId: string | null
  title: string | null
  updatedAt: number | null
  paneKey: string | null
}

/** The subset of RuntimeClient a discovery strategy needs. */
export type RuntimeCaller = {
  call(method: string, params: unknown): Promise<RuntimeResponse>
}

export type SessionDiscoveryResult =
  | { supported: true; agents: AgentRow[] }
  | { supported: false }

export type SessionDiscoveryStrategy = {
  /** RPC method used to list chat sessions. */
  method: string
  /** First Orca release that ships `method` (documentation for pruning). */
  since: string
  /** Lists chat sessions, or reports `supported: false` when the host lacks the method. */
  list(caller: RuntimeCaller): Promise<SessionDiscoveryResult>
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

/**
 * True when the runtime answered that the method does not exist, which is how
 * an older Orca reports a newer RPC. Orca's admission prologue replies
 * `method_not_found` with "Unknown method: <name>".
 */
function isUnsupportedMethod(response: RuntimeResponse): boolean {
  if (response.error?.code === 'method_not_found') return true
  return /unknown method/i.test(response.error?.message ?? '')
}

/**
 * Reads an `agent.list` result (Orca >= 1.4.262) into AgentRow rows. Orca rows
 * carry `orcaSessionId` rather than `id`; `id` and `sessionId` are accepted for
 * older or synthetic payloads.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function parseAgentList(result: unknown): AgentRow[] {
  const record = asRecord(result)
  const raw = record && Array.isArray(record.agents) ? record.agents : []
  const agents: AgentRow[] = []
  for (const value of raw) {
    const agent = asRecord(value)
    if (!agent) continue
    const id =
      nonEmptyString(agent.id) ??
      nonEmptyString(agent.sessionId) ??
      nonEmptyString(agent.orcaSessionId)
    if (!id) continue
    agents.push({
      id,
      kind: nonEmptyString(agent.kind),
      agent: nonEmptyString(agent.agent),
      state: nonEmptyString(agent.state),
      worktreeId: nonEmptyString(agent.worktreeId),
      title: nonEmptyString(agent.title),
      updatedAt: finiteNumber(agent.updatedAt),
      paneKey: nonEmptyString(agent.paneKey)
    })
  }
  return agents
}

/**
 * Reads a `session.tabs.listAll` result into the same AgentRow shape as
 * `agent.list`. Only open chat tabs exist here (`type: 'agent-session'`), and
 * the host attaches `chatStatus` only when it holds a live status row for the
 * pane, so `state`/`updatedAt` may stay null.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function parseSessionTabs(result: unknown): AgentRow[] {
  const record = asRecord(result)
  const snapshots = record && Array.isArray(record.snapshots) ? record.snapshots : []
  const agents: AgentRow[] = []
  const indexById = new Map<string, number>()
  for (const snapshotValue of snapshots) {
    const snapshot = asRecord(snapshotValue)
    const tabs = snapshot && Array.isArray(snapshot.tabs) ? snapshot.tabs : []
    for (const tabValue of tabs) {
      const tab = asRecord(tabValue)
      if (!tab || tab.type !== 'agent-session') continue
      const id = nonEmptyString(tab.sessionId)
      if (!id) continue
      const status = asRecord(tab.chatStatus)
      const row: AgentRow = {
        id,
        kind: 'chat',
        agent: nonEmptyString(tab.agent),
        state: nonEmptyString(status?.state),
        worktreeId: snapshot ? nonEmptyString(snapshot.worktree) : null,
        title: nonEmptyString(tab.title),
        updatedAt: finiteNumber(status?.updatedAt),
        paneKey: null
      }
      const existingIndex = indexById.get(id)
      if (existingIndex === undefined) {
        indexById.set(id, agents.length)
        agents.push(row)
        continue
      }
      // Snapshots may repeat a tab; keep the copy that carries a live chatStatus.
      const existing = agents[existingIndex]
      if (row.updatedAt !== null && (existing.updatedAt === null || row.updatedAt > existing.updatedAt)) {
        agents[existingIndex] = row
      }
    }
  }
  return agents
}

/** Preferred on Orca >= 1.4.262: `agent.list` covers every open chat and terminal. */
export const agentListDiscovery: SessionDiscoveryStrategy = {
  method: 'agent.list',
  since: '1.4.262',
  async list(caller) {
    const response = await caller.call('agent.list', {})
    if (response.ok !== true) {
      if (isUnsupportedMethod(response)) return { supported: false }
      throw new Error(response.error?.message ?? 'Orca runtime agent.list failed')
    }
    return { supported: true, agents: parseAgentList(response.result) }
  }
}

/**
 * Fallback for Orca 1.4.248–1.4.261, before `agent.list` existed. Only open
 * chat tabs are visible on these releases; closed chats cannot be discovered.
 */
export const sessionTabsDiscovery: SessionDiscoveryStrategy = {
  method: 'session.tabs.listAll',
  since: '1.4.248',
  async list(caller) {
    const response = await caller.call('session.tabs.listAll', null)
    if (response.ok !== true) {
      if (isUnsupportedMethod(response)) return { supported: false }
      throw new Error(response.error?.message ?? 'Orca runtime session.tabs.listAll failed')
    }
    return { supported: true, agents: parseSessionTabs(response.result) }
  }
}

/** Newest-first. The first supported strategy is cached by ChatSessionLocator. */
export const SESSION_DISCOVERY_STRATEGIES: readonly SessionDiscoveryStrategy[] = [
  agentListDiscovery,
  sessionTabsDiscovery
]

/**
 * Lists Orca chat sessions across supported Orca versions. It starts from the
 * newest discovery strategy and caches the first one the host supports.
 * `reset()` re-probes (called on runtime reconnect), so upgrading Orca switches
 * back to `agent.list` without restarting the plugin.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export class ChatSessionLocator {
  private strategyIndex = 0
  private readonly strategies: readonly SessionDiscoveryStrategy[]

  constructor(strategies: readonly SessionDiscoveryStrategy[] = SESSION_DISCOVERY_STRATEGIES) {
    this.strategies = strategies
  }

  reset(): void {
    this.strategyIndex = 0
  }

  async list(caller: RuntimeCaller): Promise<AgentRow[]> {
    for (let index = this.strategyIndex; index < this.strategies.length; index++) {
      const result = await this.strategies[index].list(caller)
      if (!result.supported) continue
      this.strategyIndex = index
      return result.agents
    }
    throw new Error(
      `Orca runtime does not support chat session listing (需要 Orca ${MIN_ORCA_VERSION} 或更新版本)`
    )
  }
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let cut = maxLength - 1
  const last = text.charCodeAt(cut - 1)
  // Do not split a surrogate pair in half.
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return `${text.slice(0, cut)}…`
}

/**
 * Fits a status bar label into the host's `statusBar.update` schema.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function clampStatusBarText(text: string): string {
  return truncate(text, STATUS_TEXT_MAX_LENGTH)
}

/**
 * Fits a status bar tooltip into the host's `statusBar.update` schema; long
 * agent or model names can push the tooltip past 256 characters, which the
 * host rejects with `invalid_params`.
 *
 * @Author: lcq
 * @AI: Claude Code | Anthropic
 */
export function clampStatusBarTooltip(tooltip: string): string {
  return truncate(tooltip, STATUS_TOOLTIP_MAX_LENGTH)
}
