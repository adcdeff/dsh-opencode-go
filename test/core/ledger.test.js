/**
 * Unit tests for lib/ledger.js: recording, retention pruning, model caps and
 * the summarized view consumed by the detail route.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { LEDGER_RETAIN_DAYS, MAX_LEDGER_MODELS } from '../../lib/constants.js'
import {
  clearLedger,
  dayKey,
  emptyLedger,
  pruneLedger,
  recordUsage,
  summarizeLedger,
} from '../../lib/ledger.js'

const NOW = new Date('2026-11-21T10:00:00.000Z')
const DAY_MS = 86_400_000

test('recordUsage rejects prototype-polluting model ids', () => {
  const ledger = emptyLedger()
  for (const model of ['__proto__', 'constructor', 'prototype']) {
    recordUsage(ledger, { model, at: NOW, usage: {} })
  }
  assert.deepEqual(ledger.days, {})
  assert.deepEqual(ledger.lastUsed, {})
  // The global prototype must be untouched.
  assert.equal({}.requests, undefined)
  assert.equal(Object.prototype.requests, undefined)
})

/**
 * @param {number} daysAgo - offset from NOW.
 * @returns {Date} timestamp.
 */
function at(daysAgo) {
  return new Date(NOW.getTime() - daysAgo * DAY_MS)
}

/**
 * @param {object} ledger - ledger.
 * @param {number} daysAgo - bucket offset.
 * @param {string} model - model id.
 * @param {object} [usage] - token counts.
 * @param {number} [estimatedAllowanceUsd] - local estimate.
 * @returns {object} ledger.
 */
function record(ledger, daysAgo, model, usage = {}, estimatedAllowanceUsd = 0) {
  return recordUsage(ledger, { model, at: at(daysAgo), usage, estimatedAllowanceUsd })
}

test('emptyLedger and dayKey produce the documented shapes', () => {
  assert.deepEqual(emptyLedger(), { days: {}, lastUsed: {} })
  assert.notEqual(emptyLedger().days, emptyLedger().days)
  assert.equal(dayKey(new Date('2026-11-21T23:59:59.999Z')), '2026-11-21')
  assert.equal(dayKey(new Date('2026-11-22T00:00:00.000Z')), '2026-11-22')
  assert.throws(() => dayKey(new Date('invalid')), TypeError)
})

test('recordUsage increments counters and sanitizes the model id', () => {
  const ledger = emptyLedger()
  recordUsage(ledger, {
    model: 'opencode-go/sonnet',
    at: NOW,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 7 },
    estimatedAllowanceUsd: 0.25,
  })
  recordUsage(ledger, {
    model: 'opencode-go/sonnet',
    at: NOW,
    usage: { inputTokens: 10, outputTokens: 1 },
    estimatedAllowanceUsd: 0.5,
  })
  const row = ledger.days['2026-11-21']['opencode-go/sonnet']
  assert.deepEqual(row, {
    requests: 2,
    inputTokens: 110,
    outputTokens: 21,
    cacheReadTokens: 5,
    cacheWriteTokens: 2,
    reasoningTokens: 7,
    estimatedAllowanceUsd: 0.75,
  })
  assert.equal(ledger.lastUsed['opencode-go/sonnet'], NOW.toISOString())

  const before = JSON.stringify(ledger)
  for (const model of [undefined, null, 42, '', '   ']) {
    assert.equal(recordUsage(ledger, { model, at: NOW }), ledger)
  }
  assert.equal(JSON.stringify(ledger), before)

  recordUsage(ledger, {
    model: 'bad\u0000model\u001fname',
    at: NOW,
    usage: { inputTokens: -10, outputTokens: Number.NaN, cacheReadTokens: Number.POSITIVE_INFINITY },
    estimatedAllowanceUsd: -3,
  })
  const sanitized = ledger.days['2026-11-21']['badmodelname']
  assert.ok(sanitized)
  assert.equal(sanitized.inputTokens, 0)
  assert.equal(sanitized.outputTokens, 0)
  assert.equal(sanitized.estimatedAllowanceUsd, 0)

  const longId = 'm'.repeat(300)
  recordUsage(ledger, { model: longId, at: NOW })
  assert.ok(ledger.lastUsed['m'.repeat(100)])
})

test('recordUsage caps models at MAX_LEDGER_MODELS and evicts least recently used rows', () => {
  const ledger = emptyLedger()
  const total = MAX_LEDGER_MODELS + 2
  for (let index = 0; index < total; index += 1) {
    record(ledger, 0, `model-${index}`)
  }
  assert.equal(Object.keys(ledger.lastUsed).length, MAX_LEDGER_MODELS)
  assert.equal(Object.keys(ledger.days['2026-11-21']).length, MAX_LEDGER_MODELS)
  assert.equal(ledger.lastUsed['model-0'], undefined)
  assert.equal(ledger.lastUsed['model-1'], undefined)
  assert.ok(ledger.lastUsed[`model-${total - 1}`])
  assert.equal(ledger.days['2026-11-21']['model-0'], undefined)
})

test('pruneLedger drops old UTC day buckets and orphaned lastUsed entries', () => {
  const ledger = emptyLedger()
  ledger.lastUsed.orphan = NOW.toISOString()
  for (const daysAgo of [0, 1, 6, 7, 40]) record(ledger, daysAgo, 'model-a')
  record(ledger, 50, 'only-old')
  ledger.days['garbage-key'] = { ghost: { requests: 1 } }

  pruneLedger(ledger, NOW, 7)
  const keys = Object.keys(ledger.days).sort()
  assert.deepEqual(keys, [
    dayKey(at(6)),
    dayKey(at(1)),
    dayKey(at(0)),
  ].sort())
  assert.equal(ledger.days[dayKey(at(7))], undefined)
  assert.equal(ledger.lastUsed['only-old'], undefined)
  assert.equal(ledger.lastUsed.orphan, undefined)
  assert.ok(ledger.lastUsed['model-a'])
})

test('pruneLedger defaults to the LEDGER_RETAIN_DAYS window', () => {
  const ledger = emptyLedger()
  record(ledger, LEDGER_RETAIN_DAYS - 1, 'kept')
  record(ledger, LEDGER_RETAIN_DAYS, 'dropped')
  pruneLedger(ledger, NOW)
  assert.ok(ledger.days[dayKey(at(LEDGER_RETAIN_DAYS - 1))])
  assert.equal(ledger.days[dayKey(at(LEDGER_RETAIN_DAYS))], undefined)
  assert.equal(ledger.lastUsed.dropped, undefined)
})

test('clearLedger empties the ledger in place', () => {
  const ledger = emptyLedger()
  record(ledger, 0, 'model-a')
  const result = clearLedger(ledger)
  assert.equal(result, ledger)
  assert.deepEqual(ledger, { days: {}, lastUsed: {} })
  assert.throws(() => clearLedger(null), TypeError)
})

test('summarizeLedger computes today/last7d/last30d/total buckets and totals', () => {
  const ledger = emptyLedger()
  record(ledger, 40, 'model-a', { inputTokens: 40 }, 0.4)
  record(ledger, 8, 'model-a', { inputTokens: 8 }, 0.08)
  record(ledger, 1, 'model-a', { inputTokens: 1 }, 0.01)
  record(ledger, 0, 'model-a', { inputTokens: 100, outputTokens: 10 }, 0.5)
  record(ledger, 0, 'model-b', { inputTokens: 7 }, 0.07)

  const summary = summarizeLedger(ledger, { now: NOW, days: 30 })
  assert.equal(summary.days, 30)
  assert.equal(summary.generatedAt, NOW.toISOString())
  assert.deepEqual(Object.keys(summary.byModel).sort(), ['model-a', 'model-b'])

  const modelA = summary.byModel['model-a']
  assert.equal(modelA.today.requests, 1)
  assert.equal(modelA.today.inputTokens, 100)
  assert.equal(modelA.last7d.requests, 2)
  assert.equal(modelA.last7d.inputTokens, 101)
  assert.equal(modelA.last30d.requests, 3)
  assert.equal(modelA.last30d.inputTokens, 109)
  assert.equal(modelA.total.requests, 4)
  assert.equal(modelA.total.inputTokens, 149)
  assert.equal(modelA.total.estimatedAllowanceUsd, 0.99)
  assert.equal(modelA.lastUsedAt, NOW.toISOString())
  assert.equal(modelA.today.cacheReadTokens, 0)
  assert.equal(modelA.today.reasoningTokens, 0)

  const modelB = summary.byModel['model-b']
  assert.equal(modelB.today.requests, 1)
  assert.equal(modelB.last30d.inputTokens, 7)
  assert.equal(modelB.total.estimatedAllowanceUsd, 0.07)

  assert.equal(summary.totals.requests, 5)
  assert.equal(summary.totals.inputTokens, 156)
  assert.equal(summary.totals.outputTokens, 10)
  assert.equal(summary.totals.estimatedAllowanceUsd, 1.06)
})

test('summarizeLedger is safe with reversed ranges, empty/absent data and malformed rows', () => {
  const empty = summarizeLedger(emptyLedger(), { now: NOW, days: -5 })
  assert.equal(empty.days, 30)
  assert.deepEqual(empty.byModel, {})
  assert.deepEqual(empty.totals, {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedAllowanceUsd: 0,
  })

  const ledger = emptyLedger()
  ledger.days['2026-11-21'] = {
    'model-a': { requests: 2, inputTokens: Number.NaN, outputTokens: -1, estimatedAllowanceUsd: 'x' },
  }
  ledger.lastUsed['model-a'] = 'not-a-date'
  ledger.days['bad-day'] = { 'model-z': { requests: 9 } }
  const summary = summarizeLedger(ledger, { now: NOW, days: 0 })
  assert.equal(summary.days, 30)
  assert.deepEqual(summary.byModel['model-a'].today, {
    requests: 2,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimatedAllowanceUsd: 0,
  })
  assert.equal(summary.byModel['model-a'].lastUsedAt, null)
  assert.equal(summary.byModel['model-z'], undefined)
  assert.equal(summarizeLedger(null).byModel !== undefined, true)
})
