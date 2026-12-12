import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeState } from '../lib/state.js'
import { normalizeCatalog } from '../lib/catalog.js'
import { normalizeUsage } from '../lib/usage.js'
import { parseUsageCsv } from '../lib/usage-export.js'
import { ERRORS } from '../lib/constants.js'

test('stored usage failures with an unknown code degrade instead of breaking the state', () => {
  const state = normalizeState({
    version: 1,
    usage: { failure: { code: 'not-a-real-code', message: 'x' } },
  })
  assert.equal(state.usage.failure.code, ERRORS.INTERNAL)
})

test('catalog strings are stripped and bounded before they reach settings/dom', () => {
  const longName = 'n'.repeat(1_000)
  const longDescription = 'd'.repeat(5_000)
  const { models } = normalizeCatalog({
    object: 'list',
    data: [
      {
        id: 'x'.repeat(300),
        type: 'chat',
        name: longName,
        description: longDescription,
      },
      {
        id: 'ok-model',
        type: 'chat',
        name: 'a\u0000b',
        description: 'ok',
      },
    ],
  })
  // The over-long id is refused; the remaining strings are capped and cleaned.
  assert.deepEqual(models.map(model => model.id), ['ok-model'])
  assert.equal(models[0].name, 'ab')
  assert.ok(models[0].description.length <= 2_000)
})

test('usage rejects an unbounded reset timestamp', () => {
  const payload = {
    usage: {
      rolling: { status: 'ok', percent: 1, resetsAt: '2'.repeat(100) },
      weekly: { status: 'ok', percent: 1, resetsAt: '2026-11-23T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 1, resetsAt: '2026-12-01T00:00:00.000Z' },
    },
  }
  assert.throws(() => normalizeUsage(payload), { code: ERRORS.INVALID_RESPONSE })
})

test('the CSV aggregator caps an unfiltered model universe', () => {
  const header = 'day,provider,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_usd'
  const rows = []
  for (let index = 0; index < 600; index++) {
    rows.push(`2026-12-13,opencode,model-${index},1,10,2,0,0,0,0.01`)
  }
  const parsed = parseUsageCsv(`${header}\r\n${rows.join('\r\n')}\r\n`, { models: [] })
  assert.equal(parsed.rows.length, 500)
  assert.equal(parsed.totals.requests, 500)
})
