/**
 * Unit tests for lib/catalog-watch.js: the watcher only schedules fetches, so a
 * fake timer and fake clock fully control it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_CATALOG_REFRESH_MS,
  MAX_CATALOG_REFRESH_MS,
  MIN_CATALOG_REFRESH_MS,
} from '../../lib/constants.js'
import { CatalogWatcher, validateCatalogInterval } from '../../lib/catalog-watch.js'

/**
 * Build a watcher with a controllable clock and timer.
 * @param {{ results?: Array<object|Error>, enabled?: boolean, intervalMs?: number }} [options] - behaviour.
 * @returns {object} harness.
 */
function harness(options = {}) {
  const timers = []
  const catalogs = []
  const failures = []
  const results = Array.isArray(options.results) ? options.results.slice() : [{ models: [] }]
  let clock = 1_000
  const watcher = new CatalogWatcher({
    fetchCatalog: async () => {
      const next = results.length > 1 ? results.shift() : results[0]
      if (next instanceof Error) throw next
      return next
    },
    onCatalog: result => catalogs.push(result),
    onFailure: error => failures.push(error),
    now: () => clock,
    setTimer: (callback, delay) => {
      const entry = { callback, delay, cancelled: false }
      timers.push(entry)
      return entry
    },
    clearTimer: (entry) => {
      if (entry !== null && typeof entry === 'object') entry.cancelled = true
    },
    intervalMs: options.intervalMs ?? DEFAULT_CATALOG_REFRESH_MS,
    enabled: options.enabled !== false,
  })
  return {
    watcher,
    timers,
    catalogs,
    failures,
    advance(ms) {
      clock += ms
    },
    pending() {
      const index = timers.findLastIndex(entry => !entry.cancelled)
      return index === -1 ? null : timers[index]
    },
  }
}

test('validateCatalogInterval enforces the 0.1h-24h window', () => {
  assert.equal(validateCatalogInterval(MIN_CATALOG_REFRESH_MS), MIN_CATALOG_REFRESH_MS)
  assert.equal(validateCatalogInterval(MAX_CATALOG_REFRESH_MS), MAX_CATALOG_REFRESH_MS)
  for (const value of [MIN_CATALOG_REFRESH_MS - 1, MAX_CATALOG_REFRESH_MS + 1, 1.5, '600000']) {
    assert.throws(() => validateCatalogInterval(value), TypeError)
  }
})

test('a disabled watcher never fetches or arms a timer', () => {
  const h = harness({ enabled: false })
  h.watcher.start({ immediate: true })
  assert.equal(h.timers.length, 0)
  assert.equal(h.watcher.getState().running, true)
})

test('start arms one timer; the tick fetches once and re-arms', async () => {
  const h = harness({ intervalMs: 3_600_000 })
  h.watcher.start()
  const first = h.pending()
  assert.ok(first)
  assert.equal(first.delay, 3_600_000)
  h.advance(3_600_000)
  first.callback()
  // The async fetch settles on a microtask.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.catalogs.length, 1)
  assert.equal(h.failures.length, 0)
  const second = h.pending()
  assert.ok(second && second !== first)
  assert.equal(second.delay, 3_600_000)
  h.watcher.stop()
})

test('start({ immediate: true }) fetches without waiting for the timer', async () => {
  const h = harness()
  h.watcher.start({ immediate: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.catalogs.length, 1)
  h.watcher.stop()
  assert.equal(h.pending(), null)
})

test('stop suppresses the callback of an in-flight fetch', async () => {
  let release
  const catalogs = []
  const watcher = new CatalogWatcher({
    fetchCatalog: () => new Promise((resolve) => { release = resolve }),
    onCatalog: result => catalogs.push(result),
    setTimer: callback => ({ callback, cancelled: false }),
    clearTimer: () => {},
  })
  watcher.start({ immediate: true })
  watcher.stop()
  release({ models: [] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(catalogs, [])
  assert.equal(watcher.getState().running, false)
})

test('failures are recorded and the cadence continues', async () => {
  const failure = new Error('boom')
  failure.code = 'network-error'
  const h = harness({ results: [failure, { models: [] }], intervalMs: MIN_CATALOG_REFRESH_MS })
  h.watcher.start({ immediate: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.failures.length, 1)
  assert.equal(h.watcher.getState().lastFailureCode, 'network-error')
  const next = h.pending()
  assert.ok(next)
  h.advance(next.delay)
  next.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.catalogs.length, 1)
  assert.equal(h.watcher.getState().lastFailureCode, null)
  h.watcher.stop()
})

test('setSchedule re-arms with the new interval and can disable', () => {
  const h = harness({ intervalMs: 3_600_000 })
  h.watcher.start()
  const before = h.pending()
  h.watcher.setSchedule({ enabled: true, intervalMs: MIN_CATALOG_REFRESH_MS })
  assert.equal(before.cancelled, true)
  assert.equal(h.pending().delay, MIN_CATALOG_REFRESH_MS)
  h.watcher.setSchedule({ enabled: false })
  assert.equal(h.pending(), null)
  h.watcher.setSchedule({ enabled: true })
  assert.equal(h.pending().delay, MIN_CATALOG_REFRESH_MS)
  h.watcher.stop()
})
