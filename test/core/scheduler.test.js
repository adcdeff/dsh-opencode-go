/**
 * Unit tests for lib/scheduler.js using fully injected fake time and timers
 * (no real sleeps).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ERRORS,
  MANUAL_REFRESH_COOLDOWN_MS,
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
} from '../../lib/constants.js'
import { OfficialRequestError } from '../../lib/fetch.js'
import { UsageScheduler, validateIntervals } from '../../lib/scheduler.js'

/** Deterministic fake clock/timer harness. */
class FakeClock {
  constructor(start = 1_000_000_000_000) {
    this.time = start
    this.timers = new Map()
    this.nextId = 1
    this.now = () => this.time
    this.setTimer = (callback, delay) => {
      const id = this.nextId
      this.nextId += 1
      this.timers.set(id, { at: this.time + Math.max(0, Math.floor(delay)), callback })
      return id
    }
    this.clearTimer = (id) => {
      this.timers.delete(id)
    }
  }

  get pendingCount() {
    return this.timers.size
  }

  get nextAt() {
    const times = [...this.timers.values()].map(timer => timer.at)
    return times.length === 0 ? null : Math.min(...times)
  }

  /**
   * Settle pending microtasks (poll completion, scheduling).
   * @returns {Promise<void>} after the microtask queue drains.
   */
  async flush() {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  }

  /**
   * Advance the clock, firing every due timer in order.
   * @param {number} ms - milliseconds to advance.
   * @returns {Promise<void>} after all due work settles.
   */
  async advance(ms) {
    const target = this.time + ms
    for (;;) {
      let next = null
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { id, timer }
      }
      if (next === null) break
      this.timers.delete(next.id)
      this.time = next.timer.at
      next.timer.callback()
      await this.flush()
    }
    if (target > this.time) this.time = target
    await this.flush()
  }
}

/** Successful usage payload. */
const USAGE = {
  rolling: { status: 'ok', percent: 10, resetsAt: null },
  weekly: { status: 'ok', percent: 20, resetsAt: null },
  monthly: { status: 'ok', percent: 30, resetsAt: null },
}

/**
 * @param {FakeClock} clock - fake clock.
 * @returns {object} success snapshot.
 */
function success(clock) {
  return { usage: USAGE, fetchedAt: new Date(clock.now()).toISOString() }
}

/**
 * @param {string} code - error code.
 * @param {object} [details] - official error details.
 * @returns {OfficialRequestError} coded error.
 */
function failure(code, details = {}) {
  return new OfficialRequestError(code, details)
}

/**
 * Build a scheduler over a fake clock with a scripted fetch sequence.
 * @param {{ clock: FakeClock, responses?: unknown[], activeMs?: number, idleMs?: number, onSnapshot?: Function }} input - harness options.
 * @returns {{ scheduler: UsageScheduler, clock: FakeClock, calls: number[], snapshots: object[] }} harness.
 */
function harness({ clock, responses = [], activeMs = 5_000, idleMs = 5_000, onSnapshot } = {}) {
  const calls = []
  const snapshots = []
  const fetchUsage = async () => {
    calls.push(clock.now())
    const entry = responses.length > 0 ? responses.shift() : { deferred: false }
    if (entry instanceof Error) throw entry
    if (entry !== null && typeof entry === 'object' && entry.deferred === true) return entry.promise
    if (entry !== null && typeof entry === 'object' && 'usage' in entry) return entry
    return success(clock)
  }
  const scheduler = new UsageScheduler({
    fetchUsage,
    onSnapshot: onSnapshot ?? (snapshot => { snapshots.push(snapshot) }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    activeMs,
    idleMs,
  })
  return { scheduler, clock, calls, snapshots }
}

test('validateIntervals accepts only integers inside the supported range', () => {
  assert.deepEqual(validateIntervals({ activeMs: MIN_INTERVAL_MS, idleMs: MAX_INTERVAL_MS }), {
    activeMs: MIN_INTERVAL_MS,
    idleMs: MAX_INTERVAL_MS,
  })
  for (const input of [
    { activeMs: MIN_INTERVAL_MS - 1, idleMs: 60_000 },
    { activeMs: 60_000, idleMs: MAX_INTERVAL_MS + 1 },
    { activeMs: 5_000.5, idleMs: 60_000 },
    { activeMs: '5000', idleMs: 60_000 },
    { idleMs: 60_000 },
    {},
  ]) {
    assert.throws(() => validateIntervals(input), TypeError)
  }
  assert.throws(
    () => new UsageScheduler({ fetchUsage: async () => success(new FakeClock()), activeMs: 1_000 }),
    TypeError,
  )
  assert.throws(() => new UsageScheduler({ fetchUsage: 'nope' }), TypeError)
})

test('start({immediate:true}) polls once and getState reports the snapshot', async () => {
  const clock = new FakeClock()
  const { scheduler, calls, snapshots } = harness({ clock })
  const snapshot = await scheduler.start()
  assert.equal(calls.length, 1)
  assert.deepEqual(snapshot, { ok: true, usage: USAGE, fetchedAt: new Date(clock.now()).toISOString() })
  assert.equal(snapshots.length, 1)
  const state = scheduler.getState()
  assert.deepEqual(Object.keys(state).sort(), [
    'authStopped',
    'inflight',
    'lastFailure',
    'lastPollAt',
    'lastSuccessAt',
    'nextPollAt',
    'polling',
    'started',
  ])
  assert.equal(state.started, true)
  assert.equal(state.authStopped, false)
  assert.equal(state.inflight, 0)
  assert.equal(state.polling, false)
  assert.equal(state.lastPollAt, clock.now())
  assert.equal(state.lastSuccessAt, clock.now())
  assert.equal(state.nextPollAt, null)
  assert.equal(state.lastFailure, null)
  // No activity ⇒ no further automatic polling.
  await clock.advance(10 * 60_000)
  assert.equal(calls.length, 1)
})

test('active activity polls every activeMs; a second start does not duplicate timers', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({ clock, activeMs: 5_000 })
  await Promise.all([scheduler.start({ immediate: false }), scheduler.start({ immediate: false })])
  assert.equal(clock.pendingCount, 0)
  scheduler.noteActivityStart()
  assert.equal(clock.pendingCount, 1)
  scheduler.noteActivityStart()
  assert.equal(clock.pendingCount, 1)
  assert.equal(calls.length, 0)
  await clock.advance(5_000)
  assert.equal(calls.length, 1)
  assert.equal(clock.pendingCount, 1)
  await clock.advance(5_000)
  assert.equal(calls.length, 2)
  await clock.advance(5_000)
  assert.equal(calls.length, 3)
  scheduler.stop()
  assert.equal(clock.pendingCount, 0)
})

test('idle confirmation poll runs exactly once after idleMs and then polling stops', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({ clock, activeMs: 5_000, idleMs: 7_000 })
  await scheduler.start()
  assert.equal(calls.length, 1)
  scheduler.noteActivityStart()
  await clock.advance(5_000)
  assert.equal(calls.length, 2)
  scheduler.noteActivityEnd()
  assert.equal(clock.pendingCount, 1)
  await clock.advance(6_999)
  assert.equal(calls.length, 2)
  await clock.advance(1)
  assert.equal(calls.length, 3)
  assert.equal(clock.pendingCount, 0)
  await clock.advance(60_000)
  assert.equal(calls.length, 3)
  scheduler.noteActivityStart()
  assert.equal(clock.pendingCount, 1)
  scheduler.stop()
})

test('idle confirmation is not skipped when activity ends while a poll is in flight', async () => {
  const clock = new FakeClock()
  let calls = 0
  const scheduler = new UsageScheduler({
    fetchUsage: async () => {
      calls += 1
      if (calls === 1) {
        // The stream starts and ends while the start poll is still running.
        scheduler.noteActivityStart()
        scheduler.noteActivityEnd()
      }
      return { usage: USAGE, fetchedAt: new Date(clock.now()).toISOString() }
    },
    onSnapshot: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    activeMs: 5_000,
    idleMs: 5_000,
  })
  await scheduler.start()
  assert.equal(calls, 1)
  // Exactly one idle confirmation is armed after the in-flight poll finished.
  assert.equal(clock.pendingCount, 1)
  await clock.advance(5_000)
  assert.equal(calls, 2)
  assert.equal(clock.pendingCount, 0)
  await clock.advance(60_000)
  assert.equal(calls, 2)
  scheduler.stop()
})

test('polls never overlap while a fetch is still running', async () => {
  const clock = new FakeClock()
  let release
  const deferred = new Promise((resolve) => { release = resolve })
  const calls = []
  let first = true
  const scheduler = new UsageScheduler({
    fetchUsage: async () => {
      calls.push(clock.now())
      if (first) {
        first = false
        return deferred
      }
      return success(clock)
    },
    onSnapshot: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    activeMs: 5_000,
    idleMs: 5_000,
  })
  await scheduler.start({ immediate: false })
  scheduler.noteActivityStart()
  await clock.advance(5_000)
  assert.equal(calls.length, 1)
  assert.equal(scheduler.getState().polling, true)
  await clock.advance(60_000)
  assert.equal(calls.length, 1)
  release(success(clock))
  await clock.flush()
  assert.equal(scheduler.getState().polling, false)
  assert.equal(clock.pendingCount, 1)
  await clock.advance(5_000)
  assert.equal(calls.length, 2)
  scheduler.stop()
})

test('refreshNow enforces the manual cooldown and works while idle', async () => {
  const clock = new FakeClock()
  const { scheduler, calls, snapshots } = harness({ clock })
  await scheduler.start({ immediate: false })
  const first = await scheduler.refreshNow()
  assert.equal(first.ok, true)
  assert.equal(calls.length, 1)
  const blocked = await scheduler.refreshNow()
  assert.equal(blocked.ok, false)
  assert.equal(blocked.failure.code, ERRORS.REFRESH_COOLDOWN)
  assert.ok(blocked.failure.retryAfterMs > 0)
  assert.ok(blocked.failure.retryAfterMs <= MANUAL_REFRESH_COOLDOWN_MS)
  assert.equal(calls.length, 1)
  assert.equal(snapshots.length, 1)
  await clock.advance(MANUAL_REFRESH_COOLDOWN_MS)
  const second = await scheduler.refreshNow()
  assert.equal(second.ok, true)
  assert.equal(calls.length, 2)
})

test('auth failures stop automatic polling but allow manual recovery', async () => {
  const clock = new FakeClock()
  const responses = [failure(ERRORS.KEY_INVALID, { status: 401 })]
  const { scheduler, calls, snapshots } = harness({ clock, responses })
  const started = await scheduler.start()
  assert.equal(started.ok, false)
  assert.equal(started.failure.code, ERRORS.KEY_INVALID)
  assert.equal(snapshots[0].ok, false)
  assert.equal(clock.pendingCount, 0)
  scheduler.noteActivityStart()
  assert.equal(clock.pendingCount, 0)
  await clock.advance(10 * 60_000)
  assert.equal(calls.length, 1)
  const recovered = await scheduler.refreshNow()
  assert.equal(recovered.ok, true)
  assert.equal(calls.length, 2)
  // Recovery re-enables automatic polling for the still-active request.
  assert.equal(clock.pendingCount, 1)
  scheduler.stop()
})

test('rate limits honor retry-after while activity continues', async () => {
  const clock = new FakeClock()
  const responses = [failure(ERRORS.RATE_LIMITED, { status: 429, retryAfterMs: 120_000 })]
  const { scheduler, calls } = harness({ clock, responses, activeMs: 5_000 })
  await scheduler.start({ immediate: false })
  scheduler.noteActivityStart()
  await clock.advance(5_000)
  assert.equal(calls.length, 1)
  assert.equal(clock.pendingCount, 1)
  await clock.advance(119_999)
  assert.equal(calls.length, 1)
  await clock.advance(1)
  assert.equal(calls.length, 2)
  assert.equal(scheduler.getState().lastFailure, null)
  scheduler.stop()

  const clockLow = new FakeClock()
  const low = harness({ clock: clockLow, responses: [failure(ERRORS.RATE_LIMITED, { retryAfterMs: 250 })] })
  await low.scheduler.start({ immediate: false })
  low.scheduler.noteActivityStart()
  await clockLow.advance(5_000)
  assert.equal(low.calls.length, 1)
  // 250ms hint is clamped up to the 5s minimum.
  await clockLow.advance(4_999)
  assert.equal(low.calls.length, 1)
  await clockLow.advance(1)
  assert.equal(low.calls.length, 2)
  low.scheduler.stop()
})

test('transient failures back off exponentially while active and reset on success', async () => {
  const clock = new FakeClock()
  const responses = [
    failure(ERRORS.NETWORK),
    failure(ERRORS.TIMEOUT),
    failure(ERRORS.UPSTREAM),
  ]
  const { scheduler, calls, snapshots } = harness({ clock, responses, activeMs: 5_000 })
  await scheduler.start({ immediate: false })
  const base = clock.now()
  scheduler.noteActivityStart()
  await clock.advance(5_000)
  assert.equal(calls.length, 1)
  await clock.advance(5_000)
  assert.equal(calls.length, 2)
  await clock.advance(10_000)
  assert.equal(calls.length, 3)
  await clock.advance(20_000)
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map(time => time - base), [5_000, 10_000, 20_000, 40_000])
  assert.equal(snapshots[0].failure.code, ERRORS.NETWORK)
  assert.equal(snapshots[1].failure.code, ERRORS.TIMEOUT)
  assert.equal(snapshots[2].failure.code, ERRORS.UPSTREAM)
  assert.equal(snapshots[3].ok, true)
  // Success resets the backoff to the configured interval.
  await clock.advance(5_000)
  assert.equal(calls.length, 5)
  scheduler.stop()
})

test('setIntervals updates and reschedules the active timer', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({ clock, activeMs: 60_000, idleMs: 60_000 })
  await scheduler.start({ immediate: false })
  scheduler.noteActivityStart()
  assert.equal(clock.nextAt, clock.now() + 60_000)
  const result = scheduler.setIntervals({ activeMs: 5_000, idleMs: 6_000 })
  assert.deepEqual(result, { activeMs: 5_000, idleMs: 6_000 })
  assert.equal(clock.nextAt, clock.now() + 5_000)
  await clock.advance(5_000)
  assert.equal(calls.length, 1)
  scheduler.noteActivityEnd()
  assert.equal(clock.nextAt, clock.now() + 6_000)
  await clock.advance(6_000)
  assert.equal(calls.length, 2)
  assert.throws(() => scheduler.setIntervals({ activeMs: 1_000, idleMs: 6_000 }), TypeError)
  scheduler.stop()
})

test('stop suppresses callbacks from an in-flight poll and start can run again', async () => {
  const clock = new FakeClock()
  let release
  const deferred = new Promise((resolve) => { release = resolve })
  const calls = []
  const snapshots = []
  const scheduler = new UsageScheduler({
    fetchUsage: async () => {
      calls.push(clock.now())
      return deferred
    },
    onSnapshot: snapshot => snapshots.push(snapshot),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  const firstPoll = scheduler.start()
  assert.equal(calls.length, 1)
  scheduler.stop()
  release(success(clock))
  const stale = await firstPoll
  assert.equal(stale, null)
  assert.equal(snapshots.length, 0)
  assert.equal(clock.pendingCount, 0)
  assert.equal(scheduler.getState().polling, false)

  // A restarted scheduler polls fresh and again delivers snapshots.
  scheduler.stop()
  const restarted = await scheduler.start()
  assert.equal(restarted.ok, true)
  assert.equal(calls.length, 2)
  assert.equal(snapshots.length, 1)
  scheduler.stop()
})

test('activity notifications before start are harmless', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({ clock })
  scheduler.noteActivityStart()
  scheduler.noteActivityEnd()
  assert.equal(clock.pendingCount, 0)
  assert.equal(calls.length, 0)
  const started = await scheduler.start()
  assert.equal(started.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(clock.pendingCount, 0)
  scheduler.stop()
})

test('a throwing onSnapshot callback does not break the polling loop', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({
    clock,
    activeMs: 5_000,
    onSnapshot: () => { throw new Error('ui exploded') },
  })
  await scheduler.start()
  assert.equal(calls.length, 1)
  scheduler.noteActivityStart()
  await clock.advance(5_000)
  assert.equal(calls.length, 2)
  scheduler.stop()
})

test('requestRefresh bypasses the manual cooldown, coalesces concurrent callers, and arms no timer', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({ clock })
  await scheduler.start()
  assert.equal(calls.length, 1)
  assert.equal(clock.pendingCount, 0, 'start without activity must not arm an automatic tick')

  await scheduler.refreshNow()
  assert.equal(calls.length, 2)
  const first = scheduler.requestRefresh({ trigger: 'turn-end' })
  const second = scheduler.requestRefresh({ trigger: 'dialog-open' })
  assert.equal(first, second, 'concurrent event refreshes must share one in-flight poll')
  await first
  assert.equal(calls.length, 3, 'manual cooldown must not block event triggers or duplicate the poll')
  assert.equal(clock.pendingCount, 0, 'event refresh must not leave an active/idle timer behind')
  assert.equal(scheduler.getState().started, true)
  scheduler.stop()
})

test('requestRefresh respects retry-after after a rate-limited poll', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({
    clock,
    responses: [failure(ERRORS.RATE_LIMITED, { retryAfterMs: 30_000 })],
  })
  await scheduler.start()
  assert.equal(calls.length, 1)
  const skipped = await scheduler.requestRefresh({ trigger: 'turn-end' })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.failure.code, ERRORS.RATE_LIMITED)
  assert.equal(calls.length, 1, 'event refresh must not hammer a rate-limited endpoint')
  const dialog = await scheduler.requestRefresh({ trigger: 'dialog-open' })
  assert.equal(dialog.ok, false)
  assert.equal(dialog.failure.code, ERRORS.RATE_LIMITED)
  assert.equal(calls.length, 1, 'opening the dialog must also respect retry-after')
  clock.time += 30_001
  const recovered = await scheduler.requestRefresh({ trigger: 'turn-end' })
  assert.equal(recovered.ok, true)
  assert.equal(calls.length, 2)
  scheduler.stop()
})

test('start after stop clears a previous credential failure, backoff, and cooldown', async () => {
  const clock = new FakeClock()
  const { scheduler, calls } = harness({
    clock,
    responses: [failure(ERRORS.RATE_LIMITED, { retryAfterMs: 60_000 })],
  })
  const first = await scheduler.start()
  assert.equal(first.ok, false)
  assert.equal(calls.length, 1)
  assert.equal(scheduler.getState().nextPollAt, null)
  scheduler.stop()
  await scheduler.start({ immediate: false })
  const retried = await scheduler.requestRefresh({ trigger: 'dialog-open' })
  assert.equal(retried.ok, true)
  assert.equal(calls.length, 2)
  assert.equal(scheduler.getState().lastFailure, null)
  scheduler.stop()
})
