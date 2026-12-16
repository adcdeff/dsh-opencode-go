/**
 * Unit tests for lib/alerts.js: thresholds, dismissal watermarks, sound
 * watermarks and the beep escalation.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ackDismiss, ackSound, beepCount, computeAlerts, thresholdOf } from '../../lib/alerts.js'

/**
 * @param {{ rolling?: number, weekly?: number, monthly?: number }} percents - meter percentages.
 * @param {string} resetsAt - shared reset instant.
 * @returns {object} usage meter map.
 */
function usage(percents, resetsAt = '2026-12-14T00:00:00.000Z') {
  const meters = {}
  for (const meter of ['rolling', 'weekly', 'monthly']) {
    const percent = percents[meter]
    if (percent === undefined) continue
    meters[meter] = { percent, status: 'ok', resetsAt }
  }
  return meters
}

test('thresholdOf maps percentages to 0/80/90/100', () => {
  assert.equal(thresholdOf(0), 0)
  assert.equal(thresholdOf(79.9), 0)
  assert.equal(thresholdOf(80), 80)
  assert.equal(thresholdOf(89.9), 80)
  assert.equal(thresholdOf(90), 90)
  assert.equal(thresholdOf(99.9), 90)
  assert.equal(thresholdOf(100), 100)
  assert.equal(thresholdOf(120), 100)
  assert.equal(thresholdOf(null), 0)
  assert.equal(thresholdOf('80'), 0)
})

test('computeAlerts lists crossed meters most severe first', () => {
  const alerts = computeAlerts(usage({ rolling: 92, weekly: 100, monthly: 81 }), {})
  assert.deepEqual(alerts.map(alert => [alert.meter, alert.threshold]), [
    ['weekly', 100],
    ['rolling', 90],
    ['monthly', 80],
  ])
  assert.ok(alerts.every(alert => alert.pendingSound === true))
  assert.deepEqual(computeAlerts(usage({ rolling: 79 }), {}), [])
  assert.deepEqual(computeAlerts(null, {}), [])
})

test('a dismissal hides the alert until a higher threshold or a new window', () => {
  const state = ackDismiss({ ack: {}, sound: {} }, 'rolling', usage({ rolling: 85 }))
  assert.deepEqual(state.ack.rolling, { threshold: 80, resetsAt: '2026-12-14T00:00:00.000Z' })
  assert.deepEqual(computeAlerts(usage({ rolling: 85 }), state), [])
  // A higher threshold re-opens the alert.
  assert.deepEqual(computeAlerts(usage({ rolling: 91 }), state).map(alert => alert.threshold), [90])
  // A new billing window re-opens the alert too.
  assert.deepEqual(
    computeAlerts(usage({ rolling: 85 }, '2026-12-15T00:00:00.000Z'), state).map(alert => alert.threshold),
    [80],
  )
  // An unknown meter is a no-op.
  assert.deepEqual(ackDismiss(state, 'nope', usage({ rolling: 85 })), state)
})

test('sound watermark clears pendingSound and re-arms on escalation', () => {
  let state = ackSound({ ack: {}, sound: {} }, ['rolling'], usage({ rolling: 85 }))
  assert.deepEqual(state.sound.rolling, { threshold: 80, resetsAt: '2026-12-14T00:00:00.000Z' })
  assert.equal(computeAlerts(usage({ rolling: 85 }), state)[0].pendingSound, false)
  assert.equal(computeAlerts(usage({ rolling: 100 }), state)[0].pendingSound, true)
  state = ackSound(state, ['unknown', 42], usage({ rolling: 85 }))
  assert.equal(Object.keys(state.sound).length, 1)
})

test('acknowledging an older threshold keeps a newer alert visible', () => {
  let state = ackDismiss({ ack: {}, sound: {} }, 'rolling', usage({ rolling: 91 }), 80)
  assert.equal(state.ack.rolling.threshold, 80)
  assert.deepEqual(computeAlerts(usage({ rolling: 91 }), state).map(alert => alert.threshold), [90])
  // Acknowledging the current threshold hides it.
  state = ackDismiss({ ack: {}, sound: {} }, 'rolling', usage({ rolling: 91 }), 90)
  assert.deepEqual(computeAlerts(usage({ rolling: 91 }), state), [])
  // An unknown seen threshold falls back to the current one.
  state = ackDismiss({ ack: {}, sound: {} }, 'rolling', usage({ rolling: 85 }), 42)
  assert.equal(state.ack.rolling.threshold, 80)
})

test('sound acknowledgement honors the seen threshold', () => {
  const state = ackSound({ ack: {}, sound: {} }, [{ meter: 'rolling', threshold: 80 }], usage({ rolling: 95 }))
  assert.equal(state.sound.rolling.threshold, 80)
  assert.equal(computeAlerts(usage({ rolling: 95 }), state)[0].pendingSound, true)
  const current = ackSound({ ack: {}, sound: {} }, [{ meter: 'rolling', threshold: 90 }], usage({ rolling: 95 }))
  assert.equal(computeAlerts(usage({ rolling: 95 }), current)[0].pendingSound, false)
})

test('beepCount escalates 1/2/3', () => {
  assert.equal(beepCount(80), 1)
  assert.equal(beepCount(90), 2)
  assert.equal(beepCount(100), 3)
  assert.equal(beepCount(0), 1)
})
