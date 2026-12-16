/**
 * Periodic official catalog check ("new model" detection).
 *
 * The watcher only decides *when* the catalog is fetched; it never talks to the
 * network itself. It is deterministic under injection: time comes from `now()`
 * and every timer from `setTimer`/`clearTimer`, so tests use a fake clock.
 *
 * It runs only while the plugin is enabled and the user has configured a key
 * (the Host enforces that), never overlaps two fetches, and stops silently when
 * `stop()` is called: no callback is ever invoked afterwards.
 */
import {
  DEFAULT_CATALOG_REFRESH_MS,
  MAX_CATALOG_REFRESH_MS,
  MIN_CATALOG_REFRESH_MS,
} from './constants.js'

/** @returns {void} */
function noop() {}

/**
 * Validate a catalog refresh interval.
 * @param {unknown} value - candidate milliseconds.
 * @returns {number} integer within the accepted window.
 */
export function validateCatalogInterval(value) {
  if (!Number.isInteger(value) || value < MIN_CATALOG_REFRESH_MS || value > MAX_CATALOG_REFRESH_MS) {
    throw new TypeError(`catalog interval must be an integer between ${MIN_CATALOG_REFRESH_MS} and ${MAX_CATALOG_REFRESH_MS} ms`)
  }
  return value
}

/**
 * Fetches the official catalog on a fixed cadence.
 */
export class CatalogWatcher {
  /**
   * @param {{
   *   fetchCatalog: () => Promise<object>,
   *   onCatalog?: (result: object) => void,
   *   onFailure?: (error: unknown) => void,
   *   now?: () => number,
   *   setTimer?: (callback: () => void, delay: number) => unknown,
   *   clearTimer?: (timer: unknown) => void,
   *   intervalMs?: number,
   *   enabled?: boolean,
   * }} input - dependencies and initial schedule.
   */
  constructor({
    fetchCatalog,
    onCatalog = noop,
    onFailure = noop,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    intervalMs = DEFAULT_CATALOG_REFRESH_MS,
    enabled = true,
  } = {}) {
    if (typeof fetchCatalog !== 'function') {
      throw new TypeError('CatalogWatcher requires a fetchCatalog function')
    }
    this.fetchCatalog = fetchCatalog
    this.onCatalog = typeof onCatalog === 'function' ? onCatalog : noop
    this.onFailure = typeof onFailure === 'function' ? onFailure : noop
    this._now = typeof now === 'function' ? now : () => Date.now()
    this._setTimer = typeof setTimer === 'function' ? setTimer : setTimeout
    this._clearTimer = typeof clearTimer === 'function' ? clearTimer : clearTimeout
    this.intervalMs = validateCatalogInterval(intervalMs)
    this.enabled = enabled === true
    this._running = false
    this._fetching = false
    this._timer = null
    this._lastAt = null
    this._lastSuccessAt = null
    this._lastFailureCode = null
    this.nextAt = null
  }

  /**
   * Begin periodic checks. Idempotent.
   * @param {{ immediate?: boolean }} [options] - whether to fetch right away.
   * @returns {void}
   */
  start({ immediate = false } = {}) {
    this._running = true
    if (!this.enabled || this._fetching) return
    if (immediate) {
      void this._tick()
      return
    }
    this._arm()
  }

  /**
   * Stop all timers and suppress callbacks from an in-flight fetch.
   * @returns {void}
   */
  stop() {
    this._running = false
    this._clear()
  }

  /**
   * Replace the schedule. A disabled schedule stops the timer; re-enabling
   * restarts it only while the watcher is running.
   * @param {{ enabled?: boolean, intervalMs?: number }} [input] - new schedule.
   * @returns {{ enabled: boolean, intervalMs: number }} applied schedule.
   */
  setSchedule({ enabled = this.enabled, intervalMs = this.intervalMs } = {}) {
    this.intervalMs = validateCatalogInterval(intervalMs)
    this.enabled = enabled === true
    this._clear()
    if (this._running && this.enabled && !this._fetching) this._arm()
    return { enabled: this.enabled, intervalMs: this.intervalMs }
  }

  /**
   * Public state for diagnostics and tests.
   * @returns {{ running: boolean, enabled: boolean, fetching: boolean, intervalMs: number, nextAt: number|null, lastAt: number|null, lastSuccessAt: number|null, lastFailureCode: string|null }} state.
   */
  getState() {
    return {
      running: this._running,
      enabled: this.enabled,
      fetching: this._fetching,
      intervalMs: this.intervalMs,
      nextAt: this.nextAt,
      lastAt: this._lastAt,
      lastSuccessAt: this._lastSuccessAt,
      lastFailureCode: this._lastFailureCode,
    }
  }

  /**
   * Arm the single pending timer.
   * @returns {void}
   */
  _arm() {
    if (!this._running || !this.enabled) return
    this._clear()
    this.nextAt = this._now() + this.intervalMs
    this._timer = this._setTimer(() => {
      this._timer = null
      this.nextAt = null
      if (!this._running || !this.enabled) return
      void this._tick()
    }, this.intervalMs)
    this._timer?.unref?.()
  }

  /**
   * Run one catalog fetch and re-arm.
   * @returns {Promise<void>} after the attempt settles.
   */
  async _tick() {
    if (this._fetching || !this._running) return
    this._fetching = true
    this._lastAt = this._now()
    try {
      const result = await this.fetchCatalog()
      if (!this._running) return
      this._lastSuccessAt = this._now()
      this._lastFailureCode = null
      try {
        this.onCatalog(result)
      } catch {
        // A consumer callback must never break the cadence.
      }
    } catch (error) {
      if (!this._running) return
      const code = typeof error === 'object' && error !== null ? error.code : undefined
      this._lastFailureCode = typeof code === 'string' ? code : 'unknown'
      try {
        this.onFailure(error)
      } catch {
        // Same rule as onCatalog.
      }
    } finally {
      this._fetching = false
      if (this._running && this.enabled) this._arm()
    }
  }

  /**
   * Clear the pending timer.
   * @returns {void}
   */
  _clear() {
    if (this._timer === null) return
    const timer = this._timer
    this._timer = null
    this.nextAt = null
    try {
      this._clearTimer(timer)
    } catch {
      // Timer implementations may fail on already-fired handles.
    }
  }
}
