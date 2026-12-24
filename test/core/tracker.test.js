/**
 * Unit tests for lib/tracker.js: session-header sanitization, pass-through
 * stream tracking and usage recording.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CHAT_BASE_URL, PROVIDER_ID } from '../../lib/constants.js'
import { emptyLedger } from '../../lib/ledger.js'
import {
  installRequestHeaders,
  installStreamTracking,
  sanitizeSessionId,
  sessionHeaderValue,
} from '../../lib/tracker.js'

/**
 * @param {object} [handlers] - mutable handler registry.
 * @returns {{ ctx: object, handlers: Record<string, Function>, disposed: () => boolean }} fake context.
 */
function fakeCtx() {
  const handlers = {}
  let disposed = false
  const ctx = {
    on: (event, handler) => {
      handlers[event] = handler
      return () => { disposed = true }
    },
  }
  return { ctx, handlers, disposed: () => disposed }
}

/**
 * @param {Array<unknown>} chunks - chunks to yield; Error instances are thrown.
 * @returns {AsyncGenerator<unknown>} source stream.
 */
async function* source(chunks) {
  for (const chunk of chunks) {
    if (chunk instanceof Error) throw chunk
    yield chunk
  }
}

/**
 * @param {object} [options] - harness options.
 * @returns {{ ctx: object, handlers: Record<string, Function>, scheduler: object, ledger: object, records: object[], logs: unknown[][], now: () => Date }} harness.
 */
function streamHarness({
  lookupModel = () => ({ cost: { input: 3, output: 15, cacheRead: null, cacheWrite: null, multipliers: null } }),
  onRecord,
  ledger = emptyLedger(),
} = {}) {
  const { ctx, handlers } = fakeCtx()
  const records = []
  const logs = []
  const events = []
  ctx.logger = { warn: (...args) => { logs.push(args) } }
  const scheduler = {
    noteActivityStart: () => events.push('start'),
    noteActivityEnd: () => events.push('end'),
  }
  const fixedNow = new Date('2026-11-21T10:00:00.000Z')
  installStreamTracking(ctx, {
    providerId: PROVIDER_ID,
    ledger,
    scheduler,
    lookupModel,
    now: () => fixedNow,
    onRecord: (record) => {
      records.push(record)
      onRecord?.(record)
    },
  })
  return { ctx, handlers, scheduler, ledger, records, logs, events, now: () => fixedNow }
}

/**
 * @param {AsyncIterable<unknown>} iterable - stream.
 * @returns {Promise<unknown[]>} collected chunks.
 */
async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('sanitizeSessionId trims, replaces unsafe characters and caps length', () => {
  assert.equal(sanitizeSessionId('  abc/def:ghi  '), 'abc-def-ghi')
  assert.equal(sanitizeSessionId('a\u0000b\nc'), 'a-b-c')
  assert.equal(sanitizeSessionId('../../etc/passwd'), '..-..-etc-passwd')
  assert.equal(sanitizeSessionId('x'.repeat(200)), 'x'.repeat(128))
  assert.equal(sanitizeSessionId(''), null)
  assert.equal(sanitizeSessionId('   '), null)
  assert.equal(sanitizeSessionId(null), null)
  assert.equal(sanitizeSessionId(42), null)
  assert.equal(sanitizeSessionId('keep_under.score-dash'), 'keep_under.score-dash')
})

test('sessionHeaderValue prefers the session id then the purpose tag', () => {
  assert.equal(sessionHeaderValue({ sessionId: 's 1' }), 's-1')
  assert.equal(sessionHeaderValue({ sessionId: 's 1', purpose: 'summary' }), 's-1')
  assert.equal(sessionHeaderValue({ purpose: 'title generation' }), 'dsh-title-generation')
  assert.equal(sessionHeaderValue({ sessionId: '', purpose: 'x' }), 'dsh-x')
  assert.equal(sessionHeaderValue({ sessionId: 42, purpose: 'x' }), 'dsh-x')
  assert.equal(sessionHeaderValue({}), 'dsh-aux')
  assert.equal(sessionHeaderValue({ sessionId: '   ' }), 'dsh-aux')
  assert.equal(sessionHeaderValue(null), null)
  assert.equal(sessionHeaderValue(undefined), null)
  assert.equal(sessionHeaderValue('raw'), null)
  const long = sessionHeaderValue({ purpose: 'p'.repeat(300) })
  assert.ok(long.startsWith('dsh-'))
  assert.ok(long.length <= 128)
})

test('installRequestHeaders tags only opencode-go requests', () => {
  const { ctx, handlers, disposed } = fakeCtx()
  const disposer = installRequestHeaders(ctx, { providerId: PROVIDER_ID })
  assert.equal(typeof handlers['llm-pi-ai/request-headers'], 'function')
  assert.equal(typeof disposer, 'function')
  disposer()
  assert.equal(disposed(), true)

  const handler = handlers['llm-pi-ai/request-headers']
  const matching = new Headers()
  let calls = 0
  const matchingResult = handler({
    provider: PROVIDER_ID,
    baseURL: CHAT_BASE_URL,
    sessionId: 'sess-1',
  }, matching, () => {
    calls += 1
    return 'next-result'
  })
  assert.equal(matchingResult, 'next-result')
  assert.equal(calls, 1)
  assert.equal(matching.get('x-opencode-session'), 'sess-1')

  const other = new Headers()
  const passthrough = handler({ provider: 'someone-else', sessionId: 'sess-1' }, other, () => 'pass')
  assert.equal(passthrough, 'pass')
  assert.equal(other.get('x-opencode-session'), null)

  const plain = {}
  handler({ provider: PROVIDER_ID, baseURL: CHAT_BASE_URL, purpose: 'title' }, plain, () => 'ok')
  assert.equal(plain['x-opencode-session'], 'dsh-title')

  assert.throws(() => installRequestHeaders(null), TypeError)
  assert.throws(() => installRequestHeaders({}), TypeError)
})

test('installRequestHeaders refuses opencode-go requests with a non-official base URL', () => {
  const { ctx, handlers } = fakeCtx()
  installRequestHeaders(ctx, { providerId: PROVIDER_ID })
  const handler = handlers['llm-pi-ai/request-headers']
  for (const baseURL of [
    'https://evil.example/v1',
    'http://opencode.ai/inference/go/openai/v1',
    'https://opencode.ai/inference/go/openai/v1/',
    'https://opencode.ai.evil.example/inference/go/openai/v1',
    undefined,
  ]) {
    const headers = new Headers()
    let nextCalls = 0
    assert.throws(
      () => handler(
        { provider: PROVIDER_ID, baseURL, sessionId: 'sess-secret' },
        headers,
        () => { nextCalls += 1; return 'next' },
      ),
      /official OpenCode Go endpoint/,
      String(baseURL),
    )
    assert.equal(nextCalls, 0, 'a refused request must never dispatch')
    assert.equal(headers.get('x-opencode-session'), null)
  }
  const other = new Headers()
  assert.equal(handler(
    { provider: 'someone-else', baseURL: 'https://gateway.example/v1' },
    other,
    () => 'pass',
  ), 'pass')
})

test('installStreamTracking passes chunks through and records the last usage chunk', async () => {
  const harness = streamHarness()
  const handler = harness.handlers['llm/stream']
  assert.equal(typeof handler, 'function')

  const firstUsage = { inputTokens: 1, outputTokens: 1 }
  const lastUsage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const chunks = [
    { delta: 'hello' },
    { delta: ' world', usage: firstUsage },
    { delta: '!', usage: lastUsage },
  ]
  const iterable = handler(
    { provider: PROVIDER_ID, model: 'opencode-go/sonnet' },
    () => source(chunks),
  )
  const received = await collect(iterable)
  assert.equal(received.length, 3)
  assert.equal(received[0], chunks[0])
  assert.equal(received[1], chunks[1])
  assert.equal(received[2], chunks[2])
  assert.deepEqual(harness.events, ['start', 'end'])
  assert.equal(harness.records.length, 1)
  assert.equal(harness.records[0].model, 'opencode-go/sonnet')
  assert.equal(harness.records[0].usage, lastUsage)
  assert.equal(harness.records[0].estimatedAllowanceUsd, 3)
  assert.equal(harness.ledger.days['2026-11-21']['opencode-go/sonnet'].requests, 1)
  assert.equal(harness.ledger.days['2026-11-21']['opencode-go/sonnet'].inputTokens, 1_000_000)
  assert.equal(
    harness.ledger.days['2026-11-21']['opencode-go/sonnet'].estimatedAllowanceUsd,
    3,
  )
})

test('installStreamTracking reports a missing catalog model with a zero estimate', async () => {
  const harness = streamHarness({ lookupModel: () => undefined })
  const iterable = harness.handlers['llm/stream'](
    { provider: PROVIDER_ID, model: 'unknown-model' },
    () => source([{ usage: { inputTokens: 10, outputTokens: 5 } }]),
  )
  await collect(iterable)
  assert.equal(harness.records.length, 1)
  assert.equal(harness.records[0].estimatedAllowanceUsd, 0)
  assert.equal(harness.ledger.days['2026-11-21']['unknown-model'].requests, 1)
  assert.equal(harness.ledger.days['2026-11-21']['unknown-model'].inputTokens, 10)
})

test('installStreamTracking passes non-opencode-go providers through untouched', async () => {
  const harness = streamHarness()
  let nextCalled = 0
  const result = harness.handlers['llm/stream'](
    { provider: 'other-provider' },
    () => {
      nextCalled += 1
      return 'inner-stream'
    },
  )
  assert.equal(result, 'inner-stream')
  assert.equal(nextCalled, 1)
  assert.deepEqual(harness.events, [])
  assert.deepEqual(harness.ledger, emptyLedger())
})

test('installStreamTracking records without a usage chunk and always ends activity', async () => {
  const harness = streamHarness()
  const iterable = harness.handlers['llm/stream'](
    { provider: PROVIDER_ID, model: 'opencode-go/sonnet' },
    () => source([{ delta: 'a' }, { delta: 'b' }]),
  )
  await collect(iterable)
  assert.deepEqual(harness.events, ['start', 'end'])
  assert.deepEqual(harness.ledger, emptyLedger())
})

test('installStreamTracking propagates stream errors after recording', async () => {
  const harness = streamHarness()
  const boom = new Error('stream boom')
  const iterable = harness.handlers['llm/stream'](
    { provider: PROVIDER_ID, model: 'opencode-go/sonnet' },
    () => source([{ usage: { inputTokens: 5, outputTokens: 0 } }, boom]),
  )
  await assert.rejects(collect(iterable), (error) => {
    assert.equal(error, boom)
    return true
  })
  assert.deepEqual(harness.events, ['start', 'end'])
  assert.equal(harness.ledger.days['2026-11-21']['opencode-go/sonnet'].requests, 1)
})

test('installStreamTracking records and ends activity when the consumer cancels', async () => {
  const harness = streamHarness()
  const iterable = harness.handlers['llm/stream'](
    { provider: PROVIDER_ID, model: 'opencode-go/sonnet' },
    () => source([{ usage: { inputTokens: 2, outputTokens: 0 } }, { delta: 'never read' }]),
  )
  for await (const _chunk of iterable) {
    break
  }
  assert.deepEqual(harness.events, ['start', 'end'])
  assert.equal(harness.ledger.days['2026-11-21']['opencode-go/sonnet'].requests, 1)
})

test('installStreamTracking isolates recording failures from the stream', async () => {
  const { ctx, handlers } = fakeCtx()
  const logs = []
  ctx.logger = { warn: (...args) => { logs.push(args) } }
  const events = []
  installStreamTracking(ctx, {
    providerId: PROVIDER_ID,
    ledger: null,
    scheduler: {
      noteActivityStart: () => events.push('start'),
      noteActivityEnd: () => events.push('end'),
    },
    lookupModel: () => ({ cost: null }),
    onRecord: () => {
      throw new Error('persistence exploded')
    },
  })
  const stream = handlers['llm/stream'](
    { provider: PROVIDER_ID, model: 'opencode-go/sonnet' },
    () => source([{ usage: { inputTokens: 1, outputTokens: 1 } }, { delta: 'still here' }]),
  )
  const chunks = await collect(stream)
  assert.deepEqual(chunks, [{ usage: { inputTokens: 1, outputTokens: 1 } }, { delta: 'still here' }])
  assert.deepEqual(events, ['start', 'end'])
  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'opencode-go: failed to record stream usage')
  assert.equal(typeof logs[0][1], 'string')
  assert.ok(!String(logs[0][1]).includes('sk-'))
})

test('installStreamTracking throws for an invalid context', () => {
  assert.throws(() => installStreamTracking(null), TypeError)
  assert.throws(() => installStreamTracking({ on: 'nope' }), TypeError)
})
