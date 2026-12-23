// Tests the Orca-native metrics derivation, runtime metadata discovery and
// the worker's runtime RPC loop against a synthetic Orca journal.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { ClaudeTranscriptParser } from './claude-transcript'
import {
  ChatSessionLocator,
  clampStatusBarText,
  clampStatusBarTooltip,
  parseSessionTabs
} from './compat'
import { MetricsStore, estimateTokens, formatStatus } from './metrics'
import type { RequestMetrics } from './metrics'
import { ClaudeTranscriptSource, TranscriptTail, parseHostAgents } from './terminal'
import activate, {
  RuntimeClient,
  deactivate,
  parseAgentList,
  parseRuntimeMetadata,
  pickAgentSession,
  pickChatSession,
  runtimeMetadataCandidates,
  selectLocalTransport,
  sendRuntimeRequest,
  sessionKey
} from './worker'

type Scope = { kind: string; turnItemId?: string }

function item(
  sequence: number,
  observedAt: number,
  body: Record<string, unknown>,
  scope: Scope = { kind: 'thread' },
  itemId = `item-${sequence}`
): Record<string, unknown> {
  return { itemId, sequence, observedAt, revision: 1, body, turnScope: scope }
}

function turnItem(
  sequence: number,
  turnId: string,
  requestedAt: number,
  startedAt: number | undefined,
  completedAt: number | undefined,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    kind: 'turn',
    turnId,
    requestedAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...extra
  }
  return item(sequence, startedAt ?? requestedAt, body, { kind: 'thread' }, `turn-item-${turnId}`)
}

function outputItem(
  sequence: number,
  observedAt: number,
  body: Record<string, unknown>,
  turnItemId: string
): Record<string, unknown> {
  return item(sequence, observedAt, body, { kind: 'turn', turnItemId }, `out-${sequence}`)
}

function message(role: 'assistant' | 'reasoning' | 'user', text: string): Record<string, unknown> {
  return { kind: 'message', role, blocks: [{ type: 'text', text }] }
}

function toolCall(name: string, input: unknown): Record<string, unknown> {
  return { kind: 'tool-call', name, input, state: 'done' }
}

function page(items: unknown[], latestTurn?: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: 'session-1',
    items,
    ...(latestTurn ? { latestTurn: { turn: latestTurn } } : {})
  }
}

function baseMetrics(overrides: Partial<RequestMetrics> = {}): RequestMetrics {
  return {
    requestId: 'req-1',
    sessionId: 'session-1',
    agent: 'claude',
    model: 'test-model',
    outputTokens: 100,
    estimated: true,
    ttftMs: 1500,
    tps: 100,
    updatedAt: 10_000,
    blocks: 1,
    running: false,
    ...overrides
  }
}

function testEndpoint(): string {
  const name = `ttft-tps-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)
}

type FakeRuntime = {
  endpoint: string
  requests: Record<string, unknown>[]
  close(): Promise<void>
}

/** Returning this from a fake runtime handler sends an `ok: false` RPC error. */
class FakeRpcError {
  constructor(
    readonly code: string,
    readonly message: string
  ) {}
}

async function startFakeRuntime(
  handler: (request: Record<string, unknown>) => unknown
): Promise<FakeRuntime> {
  const endpoint = testEndpoint()
  const requests: Record<string, unknown>[] = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk: unknown) => {
      buffer +=
        typeof chunk === 'string'
          ? chunk
          : chunk instanceof Uint8Array
            ? new TextDecoder().decode(chunk)
            : String(chunk)
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        let request: Record<string, unknown>
        try {
          request = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        requests.push(request)
        const reply = handler(request)
        if (reply !== undefined) {
          const envelope =
            reply instanceof FakeRpcError
              ? { id: request.id, ok: false, error: { code: reply.code, message: reply.message } }
              : { id: request.id, ok: true, result: reply }
          socket.write(`${JSON.stringify(envelope)}\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(endpoint, () => resolve())
  })
  return {
    endpoint,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (process.platform !== 'win32') await rm(endpoint, { force: true })
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('derives TTFT and estimated TPS from a single-step Orca turn', () => {
  const turnId = 'turn-1'
  const scopeId = `turn-item-${turnId}`
  const reasoning = 'Let me think about this problem carefully.'
  const answer = 'Hello world, this is a test answer with some words.'
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      item(0, 900, message('user', 'hello'), { kind: 'thread' }, 'user-1'),
      turnItem(1, turnId, 1000, 1300, 2500),
      outputItem(2, 1300, message('reasoning', reasoning), scopeId),
      outputItem(3, 1500, message('assistant', answer), scopeId)
    ]),
    3000
  )
  assert.ok(metrics)
  const expectedTokens = estimateTokens(reasoning) + estimateTokens(answer)
  assert.equal(metrics.requestId, turnId)
  assert.equal(metrics.ttftMs, 300)
  assert.equal(metrics.outputTokens, expectedTokens)
  assert.equal(metrics.estimated, true)
  assert.equal(metrics.blocks, 2)
  assert.equal(metrics.running, false)
  assert.equal(metrics.updatedAt, 2500)
  assert.equal(metrics.tps, expectedTokens / 1.2)
  const status = formatStatus(metrics, 3000)
  assert.equal(status.tone, 'accent')
  assert.equal(status.text.startsWith('TTFT 300ms · ≈'), true)
  assert.match(status.tooltip, /估算/)
})

test('measures only the final provider step of a tool-loop turn', () => {
  const turnId = 'turn-2'
  const scopeId = `turn-item-${turnId}`
  const firstThought = 'Need to inspect the file.'
  const finalThought = 'The file contains the answer.'
  const finalAnswer = 'The answer is 42.'
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      item(0, 900, message('user', 'what is the answer?'), { kind: 'thread' }, 'user-1'),
      turnItem(1, turnId, 1000, 1200, 5000),
      outputItem(2, 1200, message('reasoning', firstThought), scopeId),
      outputItem(3, 1400, toolCall('read', { path: 'a.ts' }), scopeId),
      outputItem(4, 3000, message('reasoning', finalThought), scopeId),
      outputItem(5, 3300, message('assistant', finalAnswer), scopeId),
      item(6, 3400, { kind: 'status', text: 'done' }, { kind: 'turn', turnItemId: scopeId }, 'status-1')
    ]),
    6000
  )
  assert.ok(metrics)
  const finalTokens = estimateTokens(finalThought) + estimateTokens(finalAnswer)
  assert.equal(metrics.ttftMs, 200)
  assert.equal(metrics.outputTokens, finalTokens)
  assert.equal(metrics.blocks, 2)
  assert.equal(metrics.tps, finalTokens / 2)
})

test('reports live TPS while the final step is still streaming', () => {
  const turnId = 'turn-3'
  const scopeId = `turn-item-${turnId}`
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      turnItem(1, turnId, 1000, 1500, undefined),
      outputItem(2, 1800, message('assistant', 'partial'), scopeId)
    ]),
    2300
  )
  assert.ok(metrics)
  const tokens = estimateTokens('partial')
  assert.equal(metrics.ttftMs, 500)
  assert.equal(metrics.running, true)
  assert.equal(metrics.updatedAt, 2300)
  assert.equal(metrics.tps, tokens / 0.8)
})

test('keeps the previous turn visible while a new turn waits for its first token', () => {
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page(
      [
        turnItem(1, 'turn-a', 100, 200, 900),
        outputItem(2, 300, message('assistant', 'done'), 'turn-item-turn-a'),
        turnItem(3, 'turn-b', 1000, undefined, undefined)
      ],
      {
        kind: 'turn',
        turnId: 'turn-b',
        requestedAt: 1000
      }
    ),
    1200
  )
  assert.ok(metrics)
  assert.equal(metrics.requestId, 'turn-a')
  assert.equal(metrics.ttftMs, 100)
})

test('uses exact output tokens when Orca exposes an estimate usage record', () => {
  const turnId = 'turn-4'
  const scopeId = `turn-item-${turnId}`
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      turnItem(1, turnId, 1000, 1100, 2100, {
        contextUsage: {
          used: { kind: 'estimate', usage: { outputTokens: 500 }, capturedAt: 2100 }
        }
      }),
      outputItem(2, 1200, message('assistant', 'hi'), scopeId)
    ]),
    3000
  )
  assert.ok(metrics)
  assert.equal(metrics.outputTokens, 500)
  assert.equal(metrics.estimated, false)
  assert.equal(metrics.ttftMs, 100)
  assert.equal(metrics.tps, 500)
  const status = formatStatus(metrics, 3000)
  assert.equal(status.text.includes('≈'), false)
  assert.match(status.text, / 500 tps/)
  assert.match(status.tooltip, /输出 tokens/)
})

test('suppresses TPS for too-short or impossibly fast generations but keeps TTFT', () => {
  const store = new MetricsStore()
  const tooFast = store.ingestHistory(
    page([
      turnItem(1, 'turn-fast', 1000, 2000, 2100, {
        contextUsage: {
          used: { kind: 'estimate', usage: { outputTokens: 5000 }, capturedAt: 2100 }
        }
      }),
      outputItem(2, 2000, message('assistant', 'x'), 'turn-item-turn-fast')
    ]),
    3000
  )
  assert.ok(tooFast)
  assert.equal(tooFast.ttftMs, 1000)
  assert.equal(tooFast.tps, null)

  const tooShort = store.ingestHistory(
    page([
      turnItem(1, 'turn-short', 1000, 2000, 2050),
      outputItem(2, 2000, message('assistant', 'short'), 'turn-item-turn-short')
    ]),
    3000
  )
  assert.ok(tooShort)
  assert.equal(tooShort.ttftMs, 1000)
  assert.equal(tooShort.tps, null)
})

test('falls back to sequence range when turn scope ids use another scheme', () => {
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      item(
        2,
        1100,
        {
          kind: 'turn',
          turnId: 'turn-fallback',
          requestedAt: 1000,
          startedAt: 1100,
          completedAt: 1600
        },
        { kind: 'thread' },
        'opaque-turn-item'
      ),
      item(3, 1100, message('assistant', 'fallback works'), { kind: 'turn', turnItemId: 'opaque-scope' }),
      item(4, 1200, message('assistant', 'still same turn'), { kind: 'turn', turnItemId: 'opaque-scope' }),
      item(
        10,
        5000,
        { kind: 'turn', turnId: 'turn-next', requestedAt: 5000 },
        { kind: 'thread' },
        'opaque-next-turn'
      )
    ]),
    6000
  )
  assert.ok(metrics)
  assert.equal(metrics.requestId, 'turn-fallback')
  assert.equal(metrics.ttftMs, 100)
  assert.equal(metrics.outputTokens, estimateTokens('fallback works') + estimateTokens('still same turn'))
})

test('reads turns carried by legacy status items with turnLifecycle', () => {
  const turnId = 'turn-legacy'
  const store = new MetricsStore()
  const metrics = store.ingestHistory(
    page([
      item(
        1,
        1000,
        {
          kind: 'status',
          text: 'running',
          turnLifecycle: {
            turnId,
            state: 'completed',
            requestedAt: 1000,
            startedAt: 1200,
            completedAt: 2200
          }
        },
        { kind: 'thread' },
        'legacy-turn-item'
      ),
      outputItem(2, 1200, message('assistant', 'legacy answer'), 'legacy-turn-item'),
      item(
        3,
        3000,
        {
          kind: 'status',
          text: 'idle',
          turnLifecycle: { turnId: 'turn-legacy-next', state: 'running', requestedAt: 3000 }
        },
        { kind: 'thread' },
        'legacy-turn-next'
      )
    ]),
    4000
  )
  assert.ok(metrics)
  assert.equal(metrics.requestId, turnId)
  assert.equal(metrics.ttftMs, 200)
  assert.equal(metrics.outputTokens, estimateTokens('legacy answer'))
})

test('formats fixed-width TTFT and TPS fields without rounding overflow', () => {
  const accent = formatStatus(baseMetrics({ ttftMs: 999.4, tps: 451.4, estimated: true }), 10_000)
  assert.equal(accent.text, 'TTFT 999ms · ≈ 451 tps')
  const boundary = formatStatus(baseMetrics({ ttftMs: 999.5, tps: 9999.6, estimated: false }), 10_000)
  assert.equal(boundary.text, 'TTFT  1.0s ·  9999 tps')
  const long = formatStatus(baseMetrics({ ttftMs: 12_345, tps: 1.4, estimated: true }), 10_000)
  assert.equal(long.text, 'TTFT 12.3s · ≈   1 tps')
  const missing = formatStatus(baseMetrics({ ttftMs: null, tps: null, estimated: true }), 10_000)
  assert.equal(missing.text, 'TTFT     — ·     — tps')
  assert.equal(formatStatus(baseMetrics(), 25_000).tone, 'neutral')
  assert.equal(formatStatus(baseMetrics(), 24_999).tone, 'accent')
})

test('estimates tokens for Latin text and CJK', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('hello world'), 2)
  assert.equal(estimateTokens('你好世界'), 4)
  assert.equal(estimateTokens('a, b'), 3)
})

test('parses runtime metadata and selects local transports on every platform', () => {
  const metadata = parseRuntimeMetadata(
    JSON.stringify({
      authToken: 'secret',
      transports: [
        { kind: 'websocket', endpoint: 'ws://127.0.0.1:6768' },
        { kind: 'unix', endpoint: '/tmp/orca.sock' }
      ]
    })
  )
  assert.ok(metadata)
  assert.equal(selectLocalTransport(metadata)?.endpoint, '/tmp/orca.sock')

  const windows = parseRuntimeMetadata(
    JSON.stringify({
      authToken: 'secret',
      transports: [{ kind: 'named-pipe', endpoint: '\\\\.\\pipe\\orca-123' }]
    })
  )
  assert.ok(windows)
  assert.equal(selectLocalTransport(windows)?.kind, 'named-pipe')

  const legacy = parseRuntimeMetadata(
    JSON.stringify({ authToken: 'secret', transport: { kind: 'unix', endpoint: '/tmp/legacy.sock' } })
  )
  assert.ok(legacy)
  assert.equal(selectLocalTransport(legacy)?.endpoint, '/tmp/legacy.sock')

  assert.equal(parseRuntimeMetadata('not json'), null)
  assert.equal(parseRuntimeMetadata(JSON.stringify({ transports: [] })), null)
})

test('finds orca-runtime.json on macOS, Windows and Linux', () => {
  assert.deepEqual(runtimeMetadataCandidates('darwin', {}, '/Users/test'), [
    join('/Users/test', 'Library', 'Application Support', 'orca', 'orca-runtime.json'),
    join('/Users/test', 'Library', 'Application Support', 'Orca', 'orca-runtime.json')
  ])
  assert.deepEqual(runtimeMetadataCandidates('win32', { APPDATA: 'C:/Users/test/AppData/Roaming' }, 'C:/Users/test'), [
    join('C:/Users/test/AppData/Roaming', 'Orca', 'orca-runtime.json'),
    join('C:/Users/test/AppData/Roaming', 'orca', 'orca-runtime.json')
  ])
  assert.deepEqual(runtimeMetadataCandidates('linux', { XDG_CONFIG_HOME: '/home/test/.config' }, '/home/test'), [
    join('/home/test/.config', 'orca', 'orca-runtime.json'),
    join('/home/test/.config', 'Orca', 'orca-runtime.json')
  ])
  assert.deepEqual(
    runtimeMetadataCandidates('darwin', { ORCA_USER_DATA_PATH: '/custom/orca' }, '/Users/test'),
    [join('/custom/orca', 'orca-runtime.json')]
  )
})

test('picks the newest working chat session and ignores terminal sessions', () => {
  const agents = parseAgentList({
    agents: [
      { id: 'term-1', kind: 'terminal', agent: 'claude', state: 'working', updatedAt: 900 },
      { id: 'chat-old', kind: 'chat', agent: 'claude', state: 'working', updatedAt: 100 },
      { id: 'chat-new', kind: 'chat', agent: 'codex', state: 'working', updatedAt: 500 },
      { id: 'chat-done', kind: 'chat', agent: 'claude', state: 'done', updatedAt: 800 }
    ]
  })
  assert.equal(pickChatSession(agents, null)?.id, 'chat-new')
  // Keep the followed session when another working chat is only marginally newer.
  assert.equal(pickChatSession(agents, 'chat-old')?.id, 'chat-old')
  assert.equal(
    pickChatSession(
      parseAgentList({
        agents: [
          { id: 'chat-old', kind: 'chat', state: 'working', updatedAt: 100 },
          { id: 'chat-new', kind: 'chat', state: 'working', updatedAt: 2000 }
        ]
      }),
      'chat-old'
    )?.id,
    'chat-new'
  )
  assert.equal(
    pickChatSession(
      parseAgentList({
        agents: [
          { id: 'chat-a', kind: 'chat', state: 'done', updatedAt: 100 },
          { id: 'chat-b', kind: 'chat', state: 'done', updatedAt: 800 }
        ]
      }),
      'chat-a'
    )?.id,
    'chat-b'
  )
  assert.equal(pickChatSession(parseAgentList({ agents: [{ id: 'term-1', kind: 'terminal', state: 'working' }] }), null), null)
})

test('parses session.tabs.listAll snapshots into chat rows', () => {
  const agents = parseSessionTabs({
    snapshots: [
      {
        worktree: 'folder:1',
        tabs: [
          { type: 'terminal', id: 'tab-term' },
          { type: 'agent-session', id: 'tab-1', sessionId: 'chat-1', agent: 'claude', title: 'first', chatStatus: { state: 'working', updatedAt: 500 } }
        ]
      },
      {
        worktree: 'folder:2',
        tabs: [
          // Open chat tab without a live host status row.
          { type: 'agent-session', id: 'tab-2', sessionId: 'chat-2', agent: 'codex', title: 'second' },
          // The same session may be mirrored in more than one snapshot.
          { type: 'agent-session', id: 'tab-1b', sessionId: 'chat-1', agent: 'claude', title: 'first' }
        ]
      },
      {
        worktree: 'folder:3',
        tabs: [
          // A later snapshot carries the chatStatus the earlier copy lacked.
          { type: 'agent-session', id: 'tab-2b', sessionId: 'chat-2', agent: 'codex', title: 'second', chatStatus: { state: 'done', updatedAt: 900 } }
        ]
      }
    ]
  })
  assert.equal(agents.length, 2)
  assert.deepEqual(agents[0], {
    id: 'chat-1',
    kind: 'chat',
    agent: 'claude',
    state: 'working',
    worktreeId: 'folder:1',
    title: 'first',
    updatedAt: 500,
    paneKey: null
  })
  assert.equal(agents[1].id, 'chat-2')
  assert.equal(agents[1].state, 'done')
  assert.equal(agents[1].updatedAt, 900)
  assert.equal(agents[1].worktreeId, 'folder:3')
  // A duplicate without chatStatus never overwrites the row that has one.
  const agentsFromStatuslessDuplicate = parseSessionTabs({
    snapshots: [
      { worktree: 'folder:1', tabs: [{ type: 'agent-session', id: 'tab-1', sessionId: 'chat-1', chatStatus: { state: 'working', updatedAt: 500 } }] },
      { worktree: 'folder:2', tabs: [{ type: 'agent-session', id: 'tab-1b', sessionId: 'chat-1' }] }
    ]
  })
  assert.equal(agentsFromStatuslessDuplicate[0].state, 'working')
  assert.equal(agentsFromStatuslessDuplicate[0].updatedAt, 500)
  assert.deepEqual(parseSessionTabs(null), [])
})

test('ChatSessionLocator falls back to session.tabs.listAll on older Orca and caches the choice', async () => {
  const calls: string[] = []
  const caller = {
    call: async (method: string, params: unknown) => {
      calls.push(method)
      if (method === 'agent.list') {
        return { ok: false, error: { code: 'method_not_found', message: 'Unknown method: agent.list' } }
      }
      assert.equal(method, 'session.tabs.listAll')
      assert.equal(params, null)
      return {
        ok: true,
        result: {
          snapshots: [
            {
              worktree: 'folder:1',
              tabs: [
                { type: 'agent-session', id: 'tab-1', sessionId: 'chat-1', agent: 'claude', chatStatus: { state: 'working', updatedAt: 1 } }
              ]
            }
          ]
        }
      }
    }
  }
  const locator = new ChatSessionLocator()
  const first = await locator.list(caller)
  assert.equal(first[0].id, 'chat-1')
  assert.deepEqual(calls, ['agent.list', 'session.tabs.listAll'])
  // The chosen strategy is cached: the missing method is not probed every poll.
  await locator.list(caller)
  assert.deepEqual(calls, ['agent.list', 'session.tabs.listAll', 'session.tabs.listAll'])
  // After a reset (runtime reconnect / Orca upgrade) discovery starts over.
  locator.reset()
  await locator.list(caller)
  assert.deepEqual(calls.slice(-2), ['agent.list', 'session.tabs.listAll'])
})

test('clamps status bar text and tooltip to the host schema limits', () => {
  const longTooltip = 'x'.repeat(300)
  assert.equal(clampStatusBarTooltip(longTooltip).length, 256)
  assert.equal(clampStatusBarTooltip(longTooltip).endsWith('…'), true)
  assert.equal(clampStatusBarTooltip('short'), 'short')
  assert.equal(clampStatusBarText('y'.repeat(70)).length, 64)
  // A surrogate pair at the cut boundary is dropped whole, not split.
  const emoji = `${'a'.repeat(254)}😀b`
  const clamped = clampStatusBarTooltip(emoji)
  assert.equal(clamped.length, 255)
  assert.equal(clamped.endsWith('a…'), true)
})

test('speaks Orca runtime RPC over a local socket with string ids', async () => {
  const runtime = await startFakeRuntime((request) => {
    if (request.method === 'status.get') return { pong: request.params }
    return undefined
  })
  try {
    const response = await sendRuntimeRequest(runtime.endpoint, 'token-1', 'status.get', { a: 1 }, 2000)
    assert.equal(response.ok, true)
    assert.deepEqual(response.result, { pong: { a: 1 } })
    assert.equal(runtime.requests.length, 1)
    assert.equal(runtime.requests[0].method, 'status.get')
    assert.equal(typeof runtime.requests[0].id, 'string')
    assert.equal(runtime.requests[0].authToken, 'token-1')
  } finally {
    await runtime.close()
  }
})

test('RuntimeClient reads runtime metadata and calls agent.list', async () => {
  const runtime = await startFakeRuntime((request) => {
    if (request.method === 'agent.list') {
      return { agents: [{ id: 'chat-1', kind: 'chat', agent: 'claude', state: 'working', updatedAt: 1 }] }
    }
    return undefined
  })
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-meta-'))
  try {
    await writeFile(
      join(dir, 'orca-runtime.json'),
      JSON.stringify({
        authToken: 'meta-token',
        transports: [{ kind: 'unix', endpoint: runtime.endpoint }]
      })
    )
    const client = new RuntimeClient(() => [join(dir, 'orca-runtime.json')])
    const response = await client.call('agent.list', {}, 2000)
    assert.equal(response.ok, true)
    assert.equal(runtime.requests[0].authToken, 'meta-token')
    const agents = parseAgentList(response.result)
    assert.equal(agents.length, 1)
    assert.equal(agents[0].id, 'chat-1')
  } finally {
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('worker activates against ORCA_USER_DATA_PATH and publishes status', async () => {
  const historyPage = page([
    turnItem(1, 'turn-live', 1000, 1200, 2200),
    outputItem(2, 1200, message('reasoning', 'thinking about it'), 'turn-item-turn-live'),
    outputItem(3, 1500, message('assistant', 'a finished answer'), 'turn-item-turn-live')
  ])
  const runtime = await startFakeRuntime((request) => {
    if (request.method === 'agent.list') {
      return {
        agents: [{ id: 'chat-live', kind: 'chat', agent: 'claude', state: 'working', updatedAt: 1, title: 'live' }]
      }
    }
    if (request.method === 'agentSession.history') return { page: historyPage }
    return undefined
  })
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-env-'))
  const previous = process.env.ORCA_USER_DATA_PATH
  const updates: Record<string, unknown>[] = []
  const logs: string[] = []
  const fakeOrca = {
    events: { on: () => {} },
    host: {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'statusBar.update') {
          updates.push(params)
          return {}
        }
        if (method === 'agents.list') return { agents: [] }
        throw new Error(`unexpected host method ${method}`)
      }
    },
    log: (message: string) => {
      logs.push(message)
    }
  } as unknown as OrcaWorkerApi
  try {
    await writeFile(
      join(dir, 'orca-runtime.json'),
      JSON.stringify({
        authToken: 'env-token',
        transports: [{ kind: 'unix', endpoint: runtime.endpoint }]
      })
    )
    process.env.ORCA_USER_DATA_PATH = dir
    activate(fakeOrca)
    await waitFor(() => updates.length > 0)
    const first = updates[0]
    assert.equal(first.id, 'ttft-tps')
    assert.equal(typeof first.text, 'string')
    assert.match(String(first.text), /^TTFT 200ms · ≈/)
    assert.equal(first.visible, true)
    assert.equal(runtime.requests.some((request) => request.method === 'agentSession.history'), true)
    const historyRequest = runtime.requests.find((request) => request.method === 'agentSession.history')
    assert.deepEqual(historyRequest?.params, { sessionId: 'chat-live', direction: 'tail', limit: 80 })
    deactivate()
  } finally {
    deactivate()
    if (previous === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previous
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('worker falls back to session.tabs.listAll on Orca 1.4.248–1.4.261 and clamps long tooltips', async () => {
  const longModel = `provider/${'m'.repeat(300)}`
  const historyPage = page([
    turnItem(1, 'turn-legacy-host', 1000, 1200, 2200, {
      contextUsage: { used: { kind: 'report', model: longModel } }
    }),
    outputItem(2, 1200, message('assistant', 'answer from an older Orca'), 'turn-item-turn-legacy-host')
  ])
  const runtime = await startFakeRuntime((request) => {
    if (request.method === 'agent.list') {
      return new FakeRpcError('method_not_found', 'Unknown method: agent.list')
    }
    if (request.method === 'session.tabs.listAll') {
      return {
        snapshots: [
          { worktree: 'folder:1', tabs: [{ type: 'terminal', id: 'tab-term' }] },
          {
            worktree: 'folder:2',
            tabs: [
              { type: 'agent-session', id: 'tab-old', sessionId: 'chat-old', agent: 'claude', chatStatus: { state: 'done', updatedAt: 10 } },
              { type: 'agent-session', id: 'tab-new', sessionId: 'chat-older-orca', agent: 'claude', chatStatus: { state: 'working', updatedAt: 20 } }
            ]
          }
        ]
      }
    }
    if (request.method === 'agentSession.history') return { page: historyPage }
    return undefined
  })
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-legacy-'))
  const previous = process.env.ORCA_USER_DATA_PATH
  const updates: Record<string, unknown>[] = []
  const logs: string[] = []
  const fakeOrca = {
    events: { on: () => {} },
    host: {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'statusBar.update') {
          updates.push(params)
          return {}
        }
        if (method === 'agents.list') return { agents: [] }
        throw new Error(`unexpected host method ${method}`)
      }
    },
    log: (message: string) => {
      logs.push(message)
    }
  } as unknown as OrcaWorkerApi
  try {
    await writeFile(
      join(dir, 'orca-runtime.json'),
      JSON.stringify({
        authToken: 'legacy-token',
        transports: [{ kind: 'unix', endpoint: runtime.endpoint }]
      })
    )
    process.env.ORCA_USER_DATA_PATH = dir
    activate(fakeOrca)
    await waitFor(() => updates.length > 0)
    const first = updates[0]
    assert.equal(first.id, 'ttft-tps')
    assert.match(String(first.text), /^TTFT 200ms · ≈/)
    // statusBar.update rejects tooltips over 256 characters.
    assert.equal(String(first.tooltip).length, 256)
    assert.equal(String(first.tooltip).endsWith('…'), true)
    assert.equal(runtime.requests[0].method, 'agent.list')
    assert.equal(runtime.requests[1].method, 'session.tabs.listAll')
    assert.equal(runtime.requests[1].params, null)
    // The unsupported method is not probed on every poll.
    assert.equal(runtime.requests.filter((request) => request.method === 'agent.list').length, 1)
    const historyRequest = runtime.requests.find((request) => request.method === 'agentSession.history')
    assert.deepEqual(historyRequest?.params, { sessionId: 'chat-older-orca', direction: 'tail', limit: 80 })
    assert.equal(logs.some((line) => line.includes('chat-older-orca')), true)
  } finally {
    deactivate()
    if (previous === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previous
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('derives terminal TTFT and TPS from Claude Code transcript entries', () => {
  const parser = new ClaudeTranscriptParser()
  parser.ingestLine(
    JSON.stringify({
      type: 'api-request',
      id: 'req-1',
      timestamp: '2026-12-23T03:00:00.000Z',
      params: { model: 'claude-sonnet-4-5' }
    })
  )
  parser.ingestLine('not json')
  parser.ingestLine(JSON.stringify({ type: 'user', message: { role: 'user' } }))
  parser.ingestLine(
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-1',
      apiBlockIndex: 0,
      timestamp: '2026-12-23T03:00:01.200Z',
      thinkingDurationMs: 200,
      message: { model: 'claude-sonnet-4-5', usage: { output_tokens: 600 } }
    })
  )
  parser.ingestLine(
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-1',
      apiBlockIndex: 1,
      timestamp: '2026-12-23T03:00:02.200Z',
      message: { model: 'claude-sonnet-4-5', usage: { output_tokens: 600 } }
    })
  )
  const metrics = parser.latestMetrics({ sessionId: 'sess-1', agent: 'claude' })
  assert.ok(metrics)
  assert.equal(metrics.source, 'terminal')
  assert.equal(metrics.requestId, 'req-1')
  assert.equal(metrics.model, 'claude-sonnet-4-5')
  assert.equal(metrics.outputTokens, 600)
  assert.equal(metrics.estimated, false)
  assert.equal(metrics.tokensEstimated, false)
  assert.equal(metrics.tpsEstimated, false)
  assert.equal(metrics.ttftMs, 1000)
  assert.equal(metrics.tps, 500)
  assert.equal(metrics.blocks, 2)
  assert.equal(metrics.running, false)
  assert.equal(metrics.updatedAt, Date.parse('2026-12-23T03:00:02.200Z'))
  const status = formatStatus(metrics, metrics.updatedAt + 500)
  assert.match(status.text, /^TTFT\s+1\.0s ·\s+500 tps$/)
  assert.match(status.tooltip, /claude-sonnet-4-5/)
  assert.match(status.tooltip, /来自 Claude Code 记录/)
  assert.match(status.tooltip, /解码耗时/)
})

test('marks terminal TPS approximate and leaves TTFT unknown without a thinking duration', () => {
  const parser = new ClaudeTranscriptParser()
  parser.ingestLine(
    JSON.stringify({
      type: 'api-request',
      id: 'req-a',
      timestamp: '2026-12-23T03:00:00.000Z',
      params: { model: 'claude-opus' }
    })
  )
  parser.ingestLine(
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-a',
      apiBlockIndex: 0,
      timestamp: '2026-12-23T03:00:02.000Z',
      message: { model: 'claude-opus', usage: { output_tokens: 400 } }
    })
  )
  // A newer request without response blocks yet is skipped.
  parser.ingestLine(
    JSON.stringify({
      type: 'api-request',
      id: 'req-b',
      timestamp: '2026-12-23T03:00:05.000Z',
      params: { model: 'claude-opus' }
    })
  )
  const metrics = parser.latestMetrics({ sessionId: 'sess-2', agent: 'claude' })
  assert.ok(metrics)
  assert.equal(metrics.requestId, 'req-a')
  assert.equal(metrics.ttftMs, null)
  assert.equal(metrics.tps, 200)
  assert.equal(metrics.estimated, true)
  assert.equal(metrics.tokensEstimated, false)
  assert.equal(metrics.tpsEstimated, true)
  const status = formatStatus(metrics, 0)
  assert.equal(status.text.includes('TTFT     —'), true)
  assert.equal(status.text.includes('≈'), true)
  assert.match(status.tooltip, /TTFT unavailable/)
  assert.match(status.tooltip, /request→last block/)
  assert.match(status.tooltip, /来自 Claude Code 记录/)
})

test('evicts old transcript requests so memory stays bounded', () => {
  const parser = new ClaudeTranscriptParser()
  for (let index = 0; index < 17; index++) {
    const id = `req-${index}`
    parser.ingestLine(
      JSON.stringify({
        type: 'api-request',
        id,
        timestamp: `2026-12-23T03:00:${String(index).padStart(2, '0')}.000Z`,
        params: { model: 'claude-sonnet-4-5' }
      })
    )
    parser.ingestLine(
      JSON.stringify({
        type: 'assistant',
        requestRef: id,
        apiBlockIndex: 0,
        timestamp: `2026-12-23T03:00:${String(index).padStart(2, '0')}.500Z`,
        thinkingDurationMs: 100,
        message: { usage: { output_tokens: 100 } }
      })
    )
  }
  // req-0 was evicted, so its late block is ignored and req-16 stays latest.
  parser.ingestLine(
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-0',
      apiBlockIndex: 1,
      timestamp: '2026-12-23T03:01:00.000Z',
      message: { usage: { output_tokens: 999 } }
    })
  )
  assert.equal(parser.latestMetrics()?.requestId, 'req-16')
  assert.equal(parser.latestMetrics()?.outputTokens, 100)
})

test('parses terminal agents from the host agents.list result', () => {
  const rows = parseHostAgents({
    agents: [
      { terminalId: 't1', title: 'work', agent: 'claude', state: 'working', stateStartedAt: 500, sessionId: 'sess-1' },
      { terminalId: 't2', title: 'old orca', agent: 'claude', state: 'done', stateStartedAt: 100 },
      { terminalId: 't3', agent: 'codex', state: 'working', stateStartedAt: 900, sessionId: 'sess-3' }
    ]
  })
  assert.deepEqual(rows, [
    {
      id: 'sess-1',
      kind: 'terminal',
      agent: 'claude',
      state: 'working',
      worktreeId: null,
      title: 'work',
      updatedAt: 500,
      paneKey: null
    },
    {
      id: 'sess-3',
      kind: 'terminal',
      agent: 'codex',
      state: 'working',
      worktreeId: null,
      title: null,
      updatedAt: 900,
      paneKey: null
    }
  ])
  assert.deepEqual(parseHostAgents(null), [])
})

test('tails transcript files incrementally and recovers from truncation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-tail-'))
  try {
    const path = join(dir, 'sess.jsonl')
    await writeFile(path, 'first\npart')
    const tail = new TranscriptTail()
    const lines: string[] = []
    await tail.read(path, (line) => lines.push(line))
    assert.deepEqual(lines, ['first'])
    await writeFile(path, 'first\npartial done\nsecond\n')
    await tail.read(path, (line) => lines.push(line))
    assert.deepEqual(lines, ['first', 'partial done', 'second'])
    await tail.read(path, (line) => lines.push(line))
    assert.deepEqual(lines, ['first', 'partial done', 'second'])
    let resets = 0
    await writeFile(path, 'fresh\n')
    await tail.read(
      path,
      (line) => lines.push(line),
      () => {
        resets += 1
      }
    )
    assert.equal(resets, 1)
    assert.deepEqual(lines, ['first', 'partial done', 'second', 'fresh'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('discovers and tails Claude transcripts under CLAUDE_CONFIG_DIR layout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-config-'))
  try {
    const projectDir = join(dir, 'projects', '-tmp-project')
    await mkdir(projectDir, { recursive: true })
    const sessionId = 'sess-claude-1'
    await writeFile(
      join(projectDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({
          type: 'api-request',
          id: 'req-1',
          timestamp: '2026-12-23T03:00:00.000Z',
          params: { model: 'claude-sonnet-4-5' }
        }),
        JSON.stringify({
          type: 'assistant',
          requestRef: 'req-1',
          apiBlockIndex: 0,
          timestamp: '2026-12-23T03:00:01.000Z',
          thinkingDurationMs: 250,
          message: { model: 'claude-sonnet-4-5', usage: { output_tokens: 250 } }
        })
      ].join('\n') + '\n'
    )
    const source = new ClaudeTranscriptSource({ configDir: dir })
    const orca = {
      host: {
        call: async (method: string) => {
          assert.equal(method, 'agents.list')
          return {
            agents: [
              { terminalId: 't1', title: 'work', agent: 'claude', state: 'working', stateStartedAt: 500, sessionId },
              { terminalId: 't2', title: 'no session', agent: 'claude', state: 'working', stateStartedAt: 600 },
              { terminalId: 't3', title: 'codex', agent: 'codex', state: 'working', stateStartedAt: 700, sessionId: 'sess-codex' },
              { terminalId: 't4', title: 'missing transcript', agent: 'claude', state: 'working', stateStartedAt: 800, sessionId: 'sess-missing' }
            ]
          }
        }
      }
    } as unknown as OrcaWorkerApi
    const rows = await source.list(orca)
    assert.deepEqual(rows.map((row) => row.id), [sessionId])
    assert.equal(rows[0].kind, 'terminal')
    const metrics = await source.poll(sessionId, { sessionId, agent: 'claude' })
    assert.ok(metrics)
    assert.equal(metrics.ttftMs, 750)
    assert.equal(metrics.outputTokens, 250)
    assert.equal(metrics.tps, 1000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('picks working terminal sessions alongside chats without mixing their identities', () => {
  const rows = [
    ...parseAgentList({
      agents: [
        { id: 'chat-done', kind: 'chat', agent: 'claude', state: 'done', updatedAt: 900 },
        { id: 'chat-working', kind: 'chat', agent: 'claude', state: 'working', updatedAt: 100 }
      ]
    }),
    ...parseHostAgents({
      agents: [
        { agent: 'claude', state: 'working', stateStartedAt: 500, sessionId: 'term-1' },
        { agent: 'claude', state: 'done', stateStartedAt: 800, sessionId: 'term-done' }
      ]
    })
  ]
  assert.equal(pickAgentSession(rows, null)?.id, 'term-1')
  assert.equal(pickAgentSession(rows, 'chat:chat-working')?.id, 'chat-working')
  assert.equal(sessionKey(rows[0]), 'chat:chat-done')
  assert.equal(sessionKey(rows[2]), 'terminal:term-1')
  assert.equal(pickAgentSession(rows, 'terminal:term-done')?.id, 'term-1')
  assert.equal(pickAgentSession([], null), null)
})

test('worker follows a Claude terminal agent through the host agents.list API', async () => {
  const runtime = await startFakeRuntime((request) => {
    if (request.method === 'agent.list') return { agents: [] }
    return undefined
  })
  const dir = await mkdtemp(join(tmpdir(), 'ttft-tps-terminal-'))
  const configDir = join(dir, 'claude')
  const projectDir = join(configDir, 'projects', '-tmp-terminal-project')
  const sessionId = 'term-session-1'
  const previous = process.env.ORCA_USER_DATA_PATH
  const previousConfig = process.env.CLAUDE_CONFIG_DIR
  const updates: Record<string, unknown>[] = []
  const logs: string[] = []
  const fakeOrca = {
    events: { on: () => {} },
    host: {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'statusBar.update') {
          updates.push(params)
          return {}
        }
        if (method === 'agents.list') {
          return {
            agents: [
              {
                terminalId: 't1',
                title: 'terminal work',
                agent: 'claude',
                state: 'working',
                stateStartedAt: 500,
                sessionId
              }
            ]
          }
        }
        throw new Error(`unexpected host method ${method}`)
      }
    },
    log: (message: string) => {
      logs.push(message)
    }
  } as unknown as OrcaWorkerApi
  try {
    await mkdir(projectDir, { recursive: true })
    await writeFile(
      join(projectDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({
          type: 'api-request',
          id: 'req-1',
          timestamp: '2026-12-23T03:00:00.000Z',
          params: { model: 'claude-sonnet-4-5' }
        }),
        JSON.stringify({
          type: 'assistant',
          requestRef: 'req-1',
          apiBlockIndex: 0,
          timestamp: '2026-12-23T03:00:01.200Z',
          thinkingDurationMs: 200,
          message: { model: 'claude-sonnet-4-5', usage: { output_tokens: 600 } }
        }),
        JSON.stringify({
          type: 'assistant',
          requestRef: 'req-1',
          apiBlockIndex: 1,
          timestamp: '2026-12-23T03:00:02.200Z',
          message: { model: 'claude-sonnet-4-5', usage: { output_tokens: 600 } }
        })
      ].join('\n') + '\n'
    )
    await writeFile(
      join(dir, 'orca-runtime.json'),
      JSON.stringify({
        authToken: 'terminal-token',
        transports: [{ kind: 'unix', endpoint: runtime.endpoint }]
      })
    )
    process.env.ORCA_USER_DATA_PATH = dir
    process.env.CLAUDE_CONFIG_DIR = configDir
    activate(fakeOrca)
    await waitFor(() => updates.length > 0)
    const first = updates[0]
    assert.equal(first.id, 'ttft-tps')
    assert.match(String(first.text), /^TTFT\s+1\.0s ·\s+500 tps$/)
    assert.match(String(first.tooltip), /来自 Claude Code 记录/)
    assert.match(String(first.tooltip), /claude-sonnet-4-5/)
    assert.equal(
      logs.some((line) => line.includes(`following Orca terminal session ${sessionId} (claude)`)),
      true
    )
    assert.equal(runtime.requests.some((request) => request.method === 'agentSession.history'), false)
  } finally {
    deactivate()
    if (previous === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previous
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  }
})
