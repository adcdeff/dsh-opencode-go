/**
 * Usage-threshold alerts.
 *
 * The three official meters (5-hour, weekly, monthly) escalate at 80, 90 and
 * 100 percent. The Host computes the *active* alerts from the last usage
 * snapshot and two watermark maps:
 *
 *  - `ack[meter]`  — the threshold the user dismissed,
 *  - `sound[meter]` — the threshold the browser already announced.
 *
 * Both watermarks carry the meter's `resetsAt`, so a new billing window re-arms
 * the alert, and a higher threshold re-arms it even after a dismissal. All
 * functions here are pure and defensive: malformed usage or state yields no
 * alerts instead of throwing.
 */
import { ALERT_METERS, ALERT_THRESHOLDS } from './constants.js'

/**
 * @param {unknown} value - candidate.
 * @returns {value is Record<string, unknown>} true for plain objects only.
 */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Highest crossed threshold for one usage percentage.
 * @param {unknown} percent - official meter percent.
 * @returns {0|80|90|100} reached threshold, 0 below 80%.
 */
export function thresholdOf(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0
  if (percent >= 100) return 100
  if (percent >= 90) return 90
  if (percent >= 80) return 80
  return 0
}

/**
 * Read one meter without trusting its shape.
 * @param {unknown} usage - usage meter map.
 * @param {string} meter - meter name.
 * @returns {{ percent: number, resetsAt: string|null }|null} meter reading.
 */
function readMeter(usage, meter) {
  if (!isPlainObject(usage)) return null
  const entry = usage[meter]
  if (!isPlainObject(entry)) return null
  const percent = typeof entry.percent === 'number' && Number.isFinite(entry.percent) ? entry.percent : null
  if (percent === null) return null
  const resetsAt = typeof entry.resetsAt === 'string' && Number.isFinite(Date.parse(entry.resetsAt))
    ? entry.resetsAt
    : null
  return { percent, resetsAt }
}

/**
 * @param {unknown} state - stored alert state.
 * @returns {{ ack: Record<string, { threshold: number, resetsAt: string|null }>, sound: Record<string, { threshold: number, resetsAt: string|null }> }} normalized maps.
 */
function readState(state) {
  const box = isPlainObject(state) ? state : {}
  const map = (value) => {
    const out = {}
    if (!isPlainObject(value)) return out
    for (const meter of ALERT_METERS) {
      const entry = value[meter]
      if (!isPlainObject(entry)) continue
      if (typeof entry.threshold !== 'number' || !ALERT_THRESHOLDS.includes(entry.threshold)) continue
      out[meter] = {
        threshold: entry.threshold,
        resetsAt: typeof entry.resetsAt === 'string' ? entry.resetsAt : null,
      }
    }
    return out
  }
  return { ack: map(box.ack), sound: map(box.sound) }
}

/**
 * @param {{ threshold: number, resetsAt: string|null }|undefined} watermark - stored watermark.
 * @param {number} threshold - currently crossed threshold.
 * @param {string|null} resetsAt - current window end.
 * @returns {boolean} whether the watermark already covers this alert.
 */
function covers(watermark, threshold, resetsAt) {
  if (watermark === undefined || watermark === null) return false
  return watermark.threshold >= threshold && watermark.resetsAt === resetsAt
}

/**
 * Compute the active usage alerts.
 * @param {unknown} usage - last successful usage snapshot.
 * @param {unknown} [state] - stored alert state (`{ack, sound}`).
 * @returns {Array<{ meter: string, threshold: number, percent: number, resetsAt: string|null, pendingSound: boolean }>} active alerts, most severe first.
 */
export function computeAlerts(usage, state = {}) {
  const { ack, sound } = readState(state)
  const alerts = []
  for (const meter of ALERT_METERS) {
    const reading = readMeter(usage, meter)
    if (reading === null) continue
    const threshold = thresholdOf(reading.percent)
    if (threshold === 0) continue
    if (covers(ack[meter], threshold, reading.resetsAt)) continue
    alerts.push({
      meter,
      threshold,
      percent: reading.percent,
      resetsAt: reading.resetsAt,
      pendingSound: !covers(sound[meter], threshold, reading.resetsAt),
    })
  }
  alerts.sort((left, right) => {
    if (left.threshold !== right.threshold) return right.threshold - left.threshold
    return ALERT_METERS.indexOf(left.meter) - ALERT_METERS.indexOf(right.meter)
  })
  return alerts
}

/**
 * Record that the user dismissed one meter's current alert.
 *
 * The caller passes the threshold the user actually saw. If usage advanced
 * between the rendered snapshot and this acknowledgement, only the seen
 * threshold is acknowledged, so the higher alert still appears.
 * @param {unknown} state - stored alert state.
 * @param {unknown} meter - meter to acknowledge.
 * @param {unknown} usage - current usage snapshot.
 * @param {unknown} [seenThreshold] - threshold shown to the user.
 * @returns {{ ack: object, sound: object }} next alert state.
 */
export function ackDismiss(state, meter, usage, seenThreshold) {
  const current = readState(state)
  if (!ALERT_METERS.includes(meter)) return current
  const reading = readMeter(usage, meter)
  if (reading === null) return current
  const currentThreshold = thresholdOf(reading.percent)
  if (currentThreshold === 0) return current
  const seen = ALERT_THRESHOLDS.includes(seenThreshold) ? seenThreshold : currentThreshold
  const threshold = Math.min(seen, currentThreshold)
  return { ...current, ack: { ...current.ack, [meter]: { threshold, resetsAt: reading.resetsAt } } }
}

/**
 * Record that the browser already announced one or more meters.
 *
 * Each entry may be a meter name or `{ meter, threshold }`; the seen threshold
 * is honored the same way as in `ackDismiss`.
 * @param {unknown} state - stored alert state.
 * @param {unknown} entries - meter names or `{meter, threshold}` objects.
 * @param {unknown} usage - current usage snapshot.
 * @returns {{ ack: object, sound: object }} next alert state.
 */
export function ackSound(state, entries, usage) {
  const current = readState(state)
  if (!Array.isArray(entries)) return current
  const sound = { ...current.sound }
  for (const entry of entries) {
    const meter = typeof entry === 'string'
      ? entry
      : (isPlainObject(entry) && typeof entry.meter === 'string' ? entry.meter : null)
    if (!ALERT_METERS.includes(meter)) continue
    const reading = readMeter(usage, meter)
    if (reading === null) continue
    const currentThreshold = thresholdOf(reading.percent)
    if (currentThreshold === 0) continue
    const seenRaw = isPlainObject(entry) && ALERT_THRESHOLDS.includes(entry.threshold)
      ? entry.threshold
      : currentThreshold
    const threshold = Math.min(seenRaw, currentThreshold)
    const existing = sound[meter]
    if (covers(existing, threshold, reading.resetsAt)) continue
    sound[meter] = { threshold, resetsAt: reading.resetsAt }
  }
  return { ...current, sound }
}

/**
 * Number of audible beeps for one threshold.
 * @param {unknown} threshold - 80, 90 or 100.
 * @returns {1|2|3} beep count.
 */
export function beepCount(threshold) {
  if (threshold >= 100) return 3
  if (threshold >= 90) return 2
  return 1
}
