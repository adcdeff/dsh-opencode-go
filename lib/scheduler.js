/**
 * Usage polling scheduler.
 *
 * The scheduler owns *when* the usage meter is fetched; it never fetches on its
 * own except through the injected `fetchUsage` function. It is deterministic
 * under injection: all time comes from `now()`, all timers from `setTimer` /
 * `clearTimer`, and no callback is ever invoked after `stop()`.
 *
 * Polling policy:
 *  - while at least one tracked stream is in flight, poll every `activeMs`;
 *  - when the last stream ends, run exactly one confirmation poll after
 *    `idleMs` and then stop automatic polling;
 *  - auth/subscription failures stop automatic polling (manual refresh still
 *    works);
 *  - rate limits honor `retry-after` (5s floor, 10min cap) while active;
 *  - transient failures back off 5s, 10s, 20s, ... capped at 5min while active.
 */
import {
  DEFAULT_ACTIVE_MS,
  DEFAULT_IDLE_MS,
  ERRORS,
  MANUAL_REFRESH_COOLDOWN_MS,
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
} from './constants.js'
import { OfficialRequestError } from './fetch.js'
import { failureFromError, isAuthFailure } from './usage.js'

/** Longest transient-failure backoff. */
const MAX_BACKOFF_MS = 5 * 60 * 1000

/** Smallest transient-failure backoff. */
const BASE_BACKOFF_MS = 5 * 1000

/** Smallest accepted rate-limit retry delay. */
const MIN_RATE_LIMIT_MS = 5 * 1000

/** Longest accepted rate-limit retry delay. */
const MAX_RATE_LIMIT_MS = 10 * 60 * 1000

/** @returns {void} */
function noop() {}

/**
 * Validate user-configured polling intervals.
 * @param {{ activeMs?: unknown, idleMs?: unknown }} input - intervals in milliseconds.
 * @returns {{ activeMs: number, idleMs: number }} validated integers.
 */
export function validateIntervals({ activeMs, idleMs } = {}) {
  for (const [name, value] of [['activeMs', activeMs], ['idleMs', idleMs]]) {
    if (!Number.isInteger(value)) {
      throw new TypeError(`${name} must be an integer number of milliseconds`)
    }
    if (value < MIN_INTERVAL_MS || value > MAX_INTERVAL_MS) {
      throw new TypeError(`${name} must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS} ms`)
    }
  }
  return { activeMs, idleMs }
}

/**
 * Clamp a rate-limit retry delay into the accepted window.
 * @param {unknown} value - hint in milliseconds.
 * @returns {number} clamped delay.
 */
function clampRateLimitDelay(value) {
  const hint = typeof value === 'number' && Number.isFinite(value) ? value : MIN_RATE_LIMIT_MS
  return Math.min(Math.max(Math.floor(hint), MIN_RATE_LIMIT_MS), MAX_RATE_LIMIT_MS)
}

/**
 * Polls the usage endpoint according to stream activity.
 */
export class UsageScheduler {
  /**
   * @param {{
   *   fetchUsage: () => Promise<{ usage: object, fetchedAt: string }>,
   *   onSnapshot?: (snapshot: object) => void,
   *   now?: () => number,
   *   setTimer?: (callback: () => void, delay: number) => unknown,
   *   clearTimer?: (timer: unknown) => void,
   *   activeMs?: number,
   *   idleMs?: number,
   * }} input - scheduler dependencies and initial intervals.
   */
  constructor({
    fetchUsage,
    onSnapshot = noop,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    activeMs = DEFAULT_ACTIVE_MS,
    idleMs = DEFAULT_IDLE_MS,
  } = {}) {
    if (typeof fetchUsage !== 'function') {
      throw new TypeError('UsageScheduler requires a fetchUsage function')
    }
    const intervals = validateIntervals({ activeMs, idleMs })
    this.fetchUsage = fetchUsage
    this.onSnapshot = typeof onSnapshot === 'function' ? onSnapshot : noop
    this._now = typeof now === 'function' ? now : () => Date.now()
    this._setTimer = typeof setTimer === 'function' ? setTimer : setTimeout
    this._clearTimer = typeof clearTimer === 'function' ? clearTimer : clearTimeout
    this.activeMs = intervals.activeMs
    this.idleMs = intervals.idleMs

    this._started = false
    this._stopped = true
    this._inflight = 0
    this._polling = false
    this._timer = null
    this._timerReason = null
    this._idlePending = false
    this._authStopped = false
    this._transientFailures = 0
    this._pollSeq = 0
    this._activePollId = 0
    this._currentPoll = null
    this._lastManualAt = null
    this._retryAt = 0

    this.nextPollAt = null
    this.lastPollAt = null
    this.lastSuccessAt = null
    this.lastFailure = null
  }

  /**
   * Begin automatic polling. Idempotent; `stop()` followed by `start()` works.
   * Activity notified before `start()` is harmless and remembered.
   * @param {{ immediate?: boolean }} [options] - whether to poll right away.
   * @returns {Promise<object|null>} snapshot of the immediate poll when one runs.
   */
  start({ immediate = true } = {}) {
    this._stopped = false
    this._started = true
    this._authStopped = false
    // A fresh start (new credential, or restart after stop) must not inherit
    // the previous key's cooldown, failure backoff, or manual-refresh gate.
    this._transientFailures = 0
    this._retryAt = 0
    this._lastManualAt = null
    this.lastFailure = null
    if (!immediate) {
      if (this._polling) return this._currentPoll
      if (this._inflight > 0 && this._timer === null) this._arm(this._activeDelayMs(), 'active')
      return Promise.resolve(null)
    }
    return this._poll('start')
  }

  /**
   * Stop all timers and suppress callbacks from in-flight polls.
   * @returns {void}
   */
  stop() {
    this._stopped = true
    this._started = false
    this._idlePending = false
    this._clearTimerNow()
    if (this._polling) {
      // The in-flight promise sees a stale id and drops its callback.
      this._activePollId = 0
      this._polling = false
      this._currentPoll = null
    }
    this.nextPollAt = null
  }

  /**
   * Note that one tracked model stream started.
   * @returns {void}
   */
  noteActivityStart() {
    this._inflight += 1
    if (this._stopped || !this._started) return
    this._idlePending = false
    if (this._authStopped || this._polling) return
    if (this._timer !== null && this._timerReason === 'active') return
    this._clearTimerNow()
    this._arm(this._activeDelayMs(), 'active')
  }

  /**
   * Note that one tracked model stream ended.
   * @returns {void}
   */
  noteActivityEnd() {
    if (this._inflight > 0) this._inflight -= 1
    if (this._inflight > 0) return
    if (this._stopped || !this._started || this._authStopped) return
    this._idlePending = true
    if (this._polling) return
    this._clearTimerNow()
    this._arm(this.idleMs, 'idle')
  }

  /**
   * Force one poll, even while idle. Honors the manual refresh cooldown.
   * @returns {Promise<object>} snapshot (`{ok:true,...}` or `{ok:false,failure}`).
   */
  refreshNow() {
    const now = this._now()
    if (this._lastManualAt !== null && now - this._lastManualAt < MANUAL_REFRESH_COOLDOWN_MS) {
      return Promise.resolve({
        ok: false,
        failure: {
          code: ERRORS.REFRESH_COOLDOWN,
          message: 'A manual refresh happened moments ago',
          retryAfterMs: MANUAL_REFRESH_COOLDOWN_MS - (now - this._lastManualAt),
        },
      })
    }
    this._lastManualAt = now
    if (this._polling) return this._currentPoll ?? Promise.resolve(null)
    this._idlePending = false
    this._clearTimerNow()
    return this._poll('manual')
  }

  /**
   * Request one event-driven refresh. Unlike the manual button this does not
   * apply the manual cooldown, and a request arriving while a poll is in flight
   * joins that poll instead of making a second request.
   * @param {{ trigger?: string }} [options] - refresh trigger name.
   * @returns {Promise<object|null>} snapshot, or null when stopped.
   */
  requestRefresh({ trigger = 'event' } = {}) {
    if (this._polling) return this._currentPoll ?? Promise.resolve(null)
    if (this._stopped) return Promise.resolve(null)
    if (this._authStopped && trigger !== 'manual') {
      return Promise.resolve({
        ok: false,
        failure: this.lastFailure ?? {
          code: ERRORS.INTERNAL,
          message: 'OpenCode request failed',
        },
      })
    }
    if (this._retryAt > this._now() && trigger !== 'manual') {
      return Promise.resolve({
        ok: false,
        failure: this.lastFailure ?? {
          code: ERRORS.RATE_LIMITED,
          message: 'OpenCode usage refresh is cooling down',
          retryAfterMs: this._retryAt - this._now(),
        },
      })
    }
    this._idlePending = false
    this._clearTimerNow()
    return this._poll(trigger)
  }

  /**
   * Replace the polling intervals.
   * @param {{ activeMs?: number, idleMs?: number }} input - new intervals.
   * @returns {{ activeMs: number, idleMs: number }} validated intervals.
   */
  setIntervals({ activeMs = this.activeMs, idleMs = this.idleMs } = {}) {
    const next = validateIntervals({ activeMs, idleMs })
    this.activeMs = next.activeMs
    this.idleMs = next.idleMs
    if (this._stopped || !this._started) return next
    if (this._timer !== null) {
      if (this._timerReason === 'idle') this._arm(this.idleMs, 'idle')
      else this._arm(this._activeDelayMs(), 'active')
    } else if (!this._polling && this._inflight > 0 && !this._authStopped) {
      this._arm(this._activeDelayMs(), 'active')
    }
    return next
  }

  /**
   * Public snapshot of the scheduler state.
   * @returns {{ inflight: number, polling: boolean, nextPollAt: number|null, lastPollAt: number|null, lastSuccessAt: number|null, lastFailure: object|null }} state.
   */
  getState() {
    return {
      started: this._started && !this._stopped,
      authStopped: this._authStopped,
      inflight: this._inflight,
      polling: this._polling,
      nextPollAt: this.nextPollAt,
      lastPollAt: this.lastPollAt,
      lastSuccessAt: this.lastSuccessAt,
      lastFailure: this.lastFailure,
    }
  }

  /**
   * Announce the snapshot and apply its consequences.
   * @param {object} snapshot - `{ok:true,usage,fetchedAt}` or `{ok:false,failure}`.
   * @returns {void}
   */
  _emit(snapshot) {
    try {
      this.onSnapshot(snapshot)
    } catch {
      // A UI callback must never break the polling loop.
    }
  }

  /**
   * Run one poll if none is running.
   * @param {string} reason - why the poll runs (`start`, `active`, `idle`, `manual`).
   * @returns {Promise<object|null>} snapshot, or null when a poll was already running.
   */
  _poll(reason) {
    if (this._polling) return this._currentPoll ?? Promise.resolve(null)
    this._polling = true
    this._clearTimerNow()
    this._pollSeq += 1
    const pollId = this._pollSeq
    this._activePollId = pollId
    this.lastPollAt = this._now()

    const run = (async () => {
      let snapshot
      try {
        const result = await this.fetchUsage()
        if (
          result === null
          || typeof result !== 'object'
          || result.usage === null
          || typeof result.usage !== 'object'
          || typeof result.fetchedAt !== 'string'
        ) {
          throw new OfficialRequestError(ERRORS.INVALID_RESPONSE)
        }
        snapshot = { ok: true, usage: result.usage, fetchedAt: result.fetchedAt }
      } catch (error) {
        snapshot = { ok: false, failure: failureFromError(error, { now: this._now() }) }
      }

      // A stopped scheduler drops automatic results; an explicit manual refresh
      // that was requested *after* stop may still resolve its own snapshot.
      if (this._stopped && reason !== 'manual') {
        if (pollId === this._activePollId) {
          this._polling = false
          this._currentPoll = null
        }
        return null
      }
      if (pollId !== this._activePollId) return null
      this._polling = false
      this._currentPoll = null

      if (snapshot.ok === true) {
        this.lastSuccessAt = this._now()
        this.lastFailure = null
        this._authStopped = false
        this._retryAt = 0
        this._transientFailures = 0
      } else {
        this.lastFailure = snapshot.failure
        const code = snapshot.failure.code
        if (isAuthFailure(code)) {
          this._authStopped = true
          this._retryAt = 0
        } else if (code === ERRORS.RATE_LIMITED) {
          // Event-driven refreshes also respect the server's retry-after.
          this._retryAt = this._now() + clampRateLimitDelay(snapshot.failure.retryAfterMs)
        } else {
          this._transientFailures += 1
          const exponent = Math.min(this._transientFailures - 1, 16)
          this._retryAt = this._now() + Math.min(BASE_BACKOFF_MS * (2 ** exponent), MAX_BACKOFF_MS)
        }
      }
      this._emit(snapshot)
      if (this._stopped) return snapshot
      this._scheduleAfterPoll(snapshot, reason)
      return snapshot
    })()

    this._currentPoll = run
    return run
  }

  /**
   * Compute the next delay while at least one stream is active.
   * @returns {number} delay in milliseconds.
   */
  _activeDelayMs() {
    if (this.lastFailure !== null && this.lastFailure.code === ERRORS.RATE_LIMITED) {
      return clampRateLimitDelay(this.lastFailure.retryAfterMs)
    }
    if (this._transientFailures > 0) {
      const exponent = Math.min(this._transientFailures - 1, 16)
      return Math.min(BASE_BACKOFF_MS * (2 ** exponent), MAX_BACKOFF_MS)
    }
    return this.activeMs
  }

  /**
   * Apply the polling policy after one poll completed.
   * @param {object} snapshot - poll result.
   * @param {string} reason - poll reason.
   * @returns {void}
   */
  _scheduleAfterPoll(snapshot, reason) {
    if (this._stopped) return
    const failureCode = snapshot.ok === true ? null : snapshot.failure.code
    if (failureCode !== null && isAuthFailure(failureCode)) {
      this._idlePending = false
      this._clearTimerNow()
      return
    }
    if (this._inflight > 0) {
      this._clearTimerNow()
      this._arm(this._activeDelayMs(), 'active')
      return
    }
    // No tracked streams remain.
    if (reason === 'idle') {
      // The single idle confirmation poll ran: stop automatic polling.
      this._idlePending = false
      this._clearTimerNow()
      return
    }
    if (this._idlePending) {
      this._idlePending = false
      this._clearTimerNow()
      this._arm(this.idleMs, 'idle')
      return
    }
    this._clearTimerNow()
  }

  /**
   * Arm the single poll timer.
   * @param {number} delay - delay in milliseconds.
   * @param {'active'|'idle'} reason - timer purpose.
   * @returns {void}
   */
  _arm(delay, reason) {
    if (this._stopped) return
    this._clearTimerNow()
    const wait = Number.isFinite(delay) && delay >= 0 ? Math.floor(delay) : this.activeMs
    this._timerReason = reason
    this.nextPollAt = this._now() + wait
    this._timer = this._setTimer(() => {
      this._timer = null
      this._timerReason = null
      this.nextPollAt = null
      if (this._stopped) return
      this._poll(reason)
    }, wait)
  }

  /**
   * Clear a pending timer, if any.
   * @returns {void}
   */
  _clearTimerNow() {
    if (this._timer !== null) {
      const timer = this._timer
      this._timer = null
      this._timerReason = null
      this.nextPollAt = null
      try {
        this._clearTimer(timer)
      } catch {
        // Timer implementations may fail on already-fired handles.
      }
    }
  }
}
