/**
 * Unit tests for lib/pricing.js: base cost math, cache pricing, time-of-day
 * multipliers and malformed-rule tolerance.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { estimateAllowanceUsd, evaluateMultiplier } from '../../lib/pricing.js'

/** Saturday 00:00 UTC (2026-01-03 is a Saturday). */
const SATURDAY = new Date('2026-01-03T00:00:00.000Z')

/** Wednesday noon UTC. */
const WEDNESDAY_NOON = new Date('2026-01-07T12:00:00.000Z')

/**
 * @param {object} cost - cost block.
 * @param {object} usage - token counts.
 * @param {Date} [at] - evaluation instant.
 * @returns {number} estimate.
 */
function estimate(cost, usage, at = WEDNESDAY_NOON) {
  return estimateAllowanceUsd(cost, usage, at)
}

test('estimateAllowanceUsd prices input, output and cache tokens per million', () => {
  const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, multipliers: null }
  const total = estimate(cost, {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 2_000_000,
    cacheWriteTokens: 1_000_000,
    reasoningTokens: 999_999,
  })
  // 3 + 7.5 + 0.6 + 3.75
  assert.equal(total, 14.85)
})

test('estimateAllowanceUsd treats missing cache prices as the input price', () => {
  const cost = { input: 2, output: 4, cacheRead: null, cacheWrite: null, multipliers: null }
  const total = estimate(cost, { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 })
  assert.equal(total, 6)
})

test('estimateAllowanceUsd returns 0 for absent/invalid cost and sanitizes usage', () => {
  assert.equal(estimate(null, { inputTokens: 1_000_000 }), 0)
  assert.equal(estimate(undefined, { inputTokens: 1_000_000 }), 0)
  const cost = { input: 3, output: 15, cacheRead: null, cacheWrite: null, multipliers: null }
  assert.equal(estimate(cost, {}), 0)
  assert.equal(estimate(cost, null), 0)
  assert.equal(estimate(cost, { inputTokens: -5, outputTokens: 'many', cacheReadTokens: Number.NaN }), 0)
})

test('estimateAllowanceUsd applies the first matching multiplier', () => {
  const cost = {
    input: 10,
    output: 0,
    cacheRead: null,
    cacheWrite: null,
    multipliers: [
      { when: { utc_days: { in: ['sat', 'sun'] } }, factor: 0.5 },
      { when: { utc_hours: { gte: '00:00', lt: '23:59' } }, factor: 0.25 },
    ],
  }
  const usage = { inputTokens: 1_000_000 }
  assert.equal(estimate(cost, usage, SATURDAY), 5)
  const wednesday = estimate(cost, usage, WEDNESDAY_NOON)
  assert.equal(wednesday, 2.5)
})

test('evaluateMultiplier handles utc_days, utc_hours and wrap-around windows', () => {
  const weekend = [{ when: { utc_days: { in: ['sat', 'sun'] } }, factor: 0.5 }]
  assert.equal(evaluateMultiplier(weekend, SATURDAY), 0.5)
  assert.equal(evaluateMultiplier(weekend, WEDNESDAY_NOON), 1)

  const businessHours = [{ when: { utc_hours: { gte: '09:00', lt: '17:00' } }, factor: 0.8 }]
  assert.equal(evaluateMultiplier(businessHours, new Date('2026-01-07T10:30:00Z')), 0.8)
  assert.equal(evaluateMultiplier(businessHours, new Date('2026-01-07T17:00:00Z')), 1)
  assert.equal(evaluateMultiplier(businessHours, new Date('2026-01-07T08:59:00Z')), 1)

  const night = [{ when: { utc_hours: { gte: '22:00', lt: '06:00' } }, factor: 0.6 }]
  assert.equal(evaluateMultiplier(night, new Date('2026-01-07T23:30:00Z')), 0.6)
  assert.equal(evaluateMultiplier(night, new Date('2026-01-07T03:00:00Z')), 0.6)
  assert.equal(evaluateMultiplier(night, new Date('2026-01-07T12:00:00Z')), 1)

  const halfOpen = [{ when: { utc_hours: { gte: '09:00' } }, factor: 0.7 }]
  assert.equal(evaluateMultiplier(halfOpen, new Date('2026-01-07T09:00:00Z')), 0.7)
  assert.equal(evaluateMultiplier(halfOpen, new Date('2026-01-07T08:59:00Z')), 1)
})

test('evaluateMultiplier evaluates nested any/all clauses', () => {
  const rules = [{
    when: {
      all: [
        { utc_days: { in: ['sat', 'sun'] } },
        { any: [
          { utc_hours: { gte: '00:00', lt: '06:00' } },
          { utc_hours: { gte: '18:00', lt: '24:00' } },
        ] },
      ],
    },
    factor: 0.4,
  }]
  assert.equal(evaluateMultiplier(rules, new Date('2026-01-03T02:00:00Z')), 0.4)
  assert.equal(evaluateMultiplier(rules, new Date('2026-01-03T20:00:00Z')), 0.4)
  assert.equal(evaluateMultiplier(rules, new Date('2026-01-03T12:00:00Z')), 1)
  assert.equal(evaluateMultiplier(rules, new Date('2026-01-07T02:00:00Z')), 1)
})

test('evaluateMultiplier treats malformed rules as no match without throwing', () => {
  const cases = [
    null,
    undefined,
    'rules',
    {},
    [null],
    ['rule'],
    [{}],
    [{ factor: 0.5 }],
    [{ when: null, factor: 0.5 }],
    [{ when: {}, factor: 0.5 }],
    [{ when: { unknown_key: [] }, factor: 0.5 }],
    [{ when: { utc_days: { in: 'sat' } }, factor: 0.5 }],
    [{ when: { utc_days: { in: ['sat'] } }, factor: 'half' }],
    [{ when: { utc_days: { in: ['sat'] } }, factor: -1 }],
    [{ when: { utc_hours: { gte: '25:00' } }, factor: 0.5 }],
    [{ when: { any: 'sat' }, factor: 0.5 }],
    [{ when: { any: [] }, factor: 0.5 }],
    [{ when: { all: [] }, factor: 0.5 }],
  ]
  for (const multipliers of cases) {
    assert.doesNotThrow(() => evaluateMultiplier(multipliers, SATURDAY))
  }
  assert.equal(evaluateMultiplier([{ when: {}, factor: 0.5 }], SATURDAY), 1)
  assert.equal(evaluateMultiplier([{ when: { unknown_key: [] }, factor: 0.5 }], SATURDAY), 1)
})

test('evaluateMultiplier accepts zero factors and neutralizes invalid dates', () => {
  const free = [{ when: { utc_days: { in: ['sat'] } }, factor: 0 }]
  assert.equal(evaluateMultiplier(free, SATURDAY), 0)
  assert.equal(evaluateMultiplier(free, new Date('invalid')), evaluateMultiplier(free, new Date()))
})

test('estimateAllowanceUsd rounds to 12 decimals', () => {
  const cost = { input: 1, output: 0, cacheRead: null, cacheWrite: null, multipliers: null }
  assert.equal(estimate(cost, { inputTokens: 1 }), 0.000001)
  const tiny = estimate(
    { input: 0.0000015, output: 0, cacheRead: null, cacheWrite: null, multipliers: null },
    { inputTokens: 1 },
  )
  assert.equal(tiny, 0.000000000002)
  const multipliable = estimate(
    { input: 1, output: 0, cacheRead: null, cacheWrite: null, multipliers: [{ when: { utc_days: { in: ['wed'] } }, factor: 1 / 3 }] },
    { inputTokens: 1 },
  )
  assert.equal(multipliable, 0.000000333333)
  assert.ok(Number.isFinite(multipliable) && multipliable >= 0)
})
