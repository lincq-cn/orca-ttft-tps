// Runs the pure transcript parser over synthetic Claude Code entries.
import { assert, test } from 'orca/testing'
import { MetricsStore, formatStatus, splitLines } from './metrics'
import { pickAgentSession, hostIsRemote } from './worker'

function apiRequest(id: string, timestamp: string): unknown {
  return { type: 'api-request', id, timestamp }
}

function assistant(
  requestRef: string,
  index: number,
  timestamp: string,
  thinkingDurationMs: number | null,
  outputTokens: number
): unknown {
  return {
    type: 'assistant',
    requestRef,
    apiBlockIndex: index,
    timestamp,
    thinkingDurationMs,
    message: { model: 'claude-test', usage: { output_tokens: outputTokens } }
  }
}

test('derives TTFT and tokens/s when the first block is thinking', () => {
  const store = new MetricsStore()
  store.ingest(apiRequest('req-1', '2026-12-03T15:16:10.427Z'))
  store.ingest(assistant('req-1', 0, '2026-12-03T15:16:17.141Z', 4302, 659))
  store.ingest(assistant('req-1', 1, '2026-12-03T15:16:17.518Z', null, 659))

  const metrics = store.latest()
  assert.ok(metrics)
  assert.equal(metrics.ttftMs, 2412)
  assert.equal(Math.round(metrics.tps ?? 0), 141)
  assert.equal(metrics.outputTokens, 659)
  assert.equal(metrics.blocks, 2)
})

test('leaves TTFT empty when the response has no thinking block', () => {
  const store = new MetricsStore()
  store.ingest(apiRequest('req-2', '2026-12-03T15:16:14.007Z'))
  store.ingest(assistant('req-2', 0, '2026-12-03T15:16:16.685Z', null, 246))

  const metrics = store.latest()
  assert.ok(metrics)
  assert.equal(metrics.ttftMs, null)
  assert.equal(metrics.tps, null)
})

test('keeps an unfinished line for the next read', () => {
  const first = splitLines('{"a":1}\n{"b":', '')
  assert.deepEqual(first.lines, ['{"a":1}'])
  assert.equal(first.carry, '{"b":')

  const second = splitLines('2}\n', first.carry)
  assert.deepEqual(second.lines, ['{"b":2}'])
  assert.equal(second.carry, '')
})

test('formats the status bar label', () => {
  const status = formatStatus(
    {
      requestId: 'req-1',
      sentAt: 0,
      model: 'claude-test',
      outputTokens: 659,
      ttftMs: 2412,
      tps: 140.8,
      updatedAt: Date.now(),
      blocks: 2
    },
    Date.now()
  )
  assert.equal(status.text, 'TTFT  2.4s ·  141 tps')
  assert.equal(
    status.tooltip,
    'claude-test · 659 output tokens (输出 tokens) · request sent → first token (请求发出 → 首个 token)'
  )
  assert.equal(status.tone, 'accent')
})

test('follows the busy agent in the focused workspace', async () => {
  assert.equal(
    await pickAgentSession([
      { state: 'done', stateStartedAt: 300, sessionId: 'old' },
      { state: 'working', stateStartedAt: 100, sessionId: 'busy' },
      { state: 'waiting', stateStartedAt: 200, sessionId: 'waiting' },
      { state: 'working', stateStartedAt: 50, sessionId: null }
    ]),
    'busy'
  )
  assert.equal(await pickAgentSession([{ state: 'done', stateStartedAt: 1, sessionId: null }]), null)
})

test('prefers a session whose transcript already exists', async () => {
  // The busy terminal just opened and has no transcript yet; the waiting one has one.
  const lookup = async (sessionId: string) => (sessionId === 'waiting' ? '/tmp/x.jsonl' : null)
  assert.equal(
    await pickAgentSession(
      [
        { state: 'working', stateStartedAt: 100, sessionId: 'busy' },
        { state: 'waiting', stateStartedAt: 200, sessionId: 'waiting' }
      ],
      lookup
    ),
    'waiting'
  )
})

test('hides the status item for a workspace on another host', () => {
  const rows = [
    { id: 'a::/Users/me', name: 'main', branch: 'main', hostId: 'local' },
    { id: 'b::/root', name: 'root', branch: 'master', hostId: 'runtime:abc' },
    { id: 'folder:1', name: '破壁', branch: null, hostId: 'ssh:host' }
  ]
  // Same id as the focused context.
  assert.equal(hostIsRemote(rows, 'b::/root', 'root', 'master'), true)
  assert.equal(hostIsRemote(rows, 'a::/Users/me', 'main', 'main'), false)
  // The context may name a worktree by identity; name + branch still match it.
  assert.equal(hostIsRemote(rows, 'identity:wt2:runtime:abc', 'root', 'master'), true)
  // Unknown workspace: keep the current behaviour instead of hiding.
  assert.equal(hostIsRemote(rows, 'missing', 'nope', 'x'), false)
  // A name shared by a local and a remote workspace is not enough to hide.
  assert.equal(
    hostIsRemote(
      [
        { id: 'l', name: 'dup', branch: 'main', hostId: 'local' },
        { id: 'r', name: 'dup', branch: 'main', hostId: 'runtime:x' }
      ],
      'identity:z',
      'dup',
      'main'
    ),
    false
  )
})

test('keeps the status bar width constant as values change', () => {
  const now = Date.now()
  const base = {
    requestId: 'req',
    sentAt: 0,
    model: null,
    outputTokens: 0,
    updatedAt: now,
    blocks: 1
  }
  const texts = [
    formatStatus(null, now).text,
    formatStatus({ ...base, ttftMs: 412, tps: 9.2 }, now).text,
    formatStatus({ ...base, ttftMs: 2412, tps: 158 }, now).text,
    formatStatus({ ...base, ttftMs: 15800, tps: 1204 }, now).text,
    formatStatus({ ...base, ttftMs: 99_960, tps: 9999 }, now).text,
    formatStatus({ ...base, ttftMs: null, tps: null }, now).text
  ]
  for (const text of texts) assert.equal(text.length, 21)
})
