/**
 * Unit tests for lib/state.js: path resolution, strict normalization, corrupt
 * file quarantine and the debounced atomic StateStore.
 *
 * Every filesystem test runs inside a unique directory under os.tmpdir().
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import * as nodeFs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { ERRORS, LEDGER_RETAIN_DAYS, STATE_VERSION } from '../../lib/constants.js'
import {
  StateStore,
  defaultState,
  normalizeState,
  resolveStatePath,
} from '../../lib/state.js'

const TMP_ROOT = await mkdtemp(path.join(os.tmpdir(), 'dsh-opencode-go-state-'))

after(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

let caseId = 0

/**
 * @returns {Promise<string>} a fresh absolute state file path.
 */
async function freshStatePath() {
  caseId += 1
  return path.join(TMP_ROOT, `case-${caseId}`, 'opencode-go', 'state-default.json')
}

/**
 * @returns {object} a valid usage meter snapshot.
 */
function validUsage() {
  return {
    fetchedAt: '2026-11-21T09:00:00.000Z',
    usage: {
      rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
      weekly: { status: 'ok', percent: 12.5, resetsAt: '2026-11-24T00:00:00.000Z' },
      monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
    },
    failure: null,
  }
}

/**
 * @returns {object} a valid catalog snapshot.
 */
function validCatalog() {
  return {
    fetchedAt: '2026-11-21T09:00:00.000Z',
    models: [
      {
        id: 'opencode-go/sonnet',
        name: 'Sonnet',
        type: 'chat',
        description: 'Balanced',
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        input: ['text', 'image'],
        reasoning: { supported: true, efforts: ['low', 'high'] },
        tools: true,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, multipliers: null },
        monthlyUsage: { go: 60, 'go-plus': 120, 'go-teams': null },
        free: false,
        featured: true,
        privacy: { training: false, zdr: true, limitedRegions: false },
      },
    ],
  }
}

test('resolveStatePath builds an absolute per-profile path under DSH home', () => {
  const home = path.join(os.tmpdir(), 'dsh-home-fixture')
  const withHome = resolveStatePath({
    env: { DSH_HOME: home, DSH_PROFILE: 'work-1' },
    homedir: path.join(os.tmpdir(), 'ignored'),
  })
  assert.equal(withHome, path.join(home, 'opencode-go', 'state-work-1.json'))
  assert.equal(path.isAbsolute(withHome), true)

  const defaultHome = resolveStatePath({ env: {}, homedir: path.join(os.tmpdir(), 'fake-home') })
  assert.equal(
    defaultHome,
    path.join(os.tmpdir(), 'fake-home', '.dsh', 'opencode-go', 'state-default.json'),
  )

  const sanitized = resolveStatePath({
    env: { DSH_HOME: home, DSH_PROFILE: '../evil profile/../../x' },
    homedir: os.tmpdir(),
  })
  assert.equal(path.dirname(sanitized), path.join(home, 'opencode-go'))
  assert.ok(!path.basename(sanitized).includes('/'))
  assert.ok(!path.basename(sanitized).includes('\\'))

  assert.equal(
    path.basename(resolveStatePath({ env: { DSH_HOME: home, DSH_PROFILE: '***' } })),
    'state-default.json',
  )
  assert.equal(
    path.basename(resolveStatePath({ env: { DSH_HOME: home, DSH_PROFILE: 'a'.repeat(200) } })),
    `state-${'a'.repeat(64)}.json`,
  )
})

test('resolveStatePath falls back to DSH_PROFILE_DIR when DSH_PROFILE is absent', () => {
  const home = path.join(os.tmpdir(), 'dsh-home-fixture')
  const profileDir = path.join(home, 'profiles', 'desktop')
  assert.equal(
    resolveStatePath({ env: { DSH_HOME: home, DSH_PROFILE_DIR: profileDir } }),
    path.join(home, 'opencode-go', 'state-desktop.json'),
  )
  // DSH_PROFILE wins over the directory basename.
  assert.equal(
    resolveStatePath({
      env: { DSH_HOME: home, DSH_PROFILE: 'work-1', DSH_PROFILE_DIR: profileDir },
    }),
    path.join(home, 'opencode-go', 'state-work-1.json'),
  )
  // Empty values fall through to the default profile.
  assert.equal(
    path.basename(resolveStatePath({
      env: { DSH_HOME: home, DSH_PROFILE: '', DSH_PROFILE_DIR: '' },
    })),
    'state-default.json',
  )
})

test('resolveStatePath discovers the Desktop profile directory from the host argv', () => {
  const home = path.join(os.tmpdir(), 'dsh-home-fixture')
  const profileDir = path.join(home, 'profiles', 'desktop')
  assert.equal(
    resolveStatePath({
      env: { DSH_HOME: home },
      homedir: os.tmpdir(),
      argv: ['node', 'host.js', profileDir, '--frame-receiver-path', 'x.node'],
    }),
    path.join(home, 'opencode-go', 'state-desktop.json'),
  )
  // An unrelated absolute path is not treated as a profile.
  assert.equal(
    path.basename(resolveStatePath({
      env: { DSH_HOME: home },
      homedir: os.tmpdir(),
      argv: ['node', path.join(home, 'elsewhere', 'desktop')],
    })),
    'state-default.json',
  )
})

test('resolveStatePath honors process.env-like objects (regression: env is not plain)', () => {
  const home = path.resolve('C:/tmp/x')
  const expected = path.join(home, 'opencode-go', 'state-p.json')
  // Explicit literal env, as requested by the integration contract.
  assert.equal(
    resolveStatePath({ env: { DSH_HOME: 'C:/tmp/x', DSH_PROFILE: 'p' }, homedir: os.tmpdir() }),
    expected,
  )

  // A class-instance env stands in for process.env, whose prototype is not
  // Object.prototype. The old plain-object guard silently ignored it.
  class EnvLike {
    constructor(values) {
      Object.assign(this, values)
    }
  }
  const envLike = new EnvLike({ DSH_HOME: 'C:/tmp/x', DSH_PROFILE: 'p' })
  assert.notEqual(Object.getPrototypeOf(envLike), Object.prototype)
  assert.equal(resolveStatePath({ env: envLike, homedir: os.tmpdir() }), expected)

  // The real default argument must also be honored.
  const savedHome = process.env.DSH_HOME
  const savedProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = 'C:/tmp/x'
    process.env.DSH_PROFILE = 'p'
    assert.notEqual(Object.getPrototypeOf(process.env), Object.prototype)
    assert.equal(resolveStatePath(), expected)
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = savedProfile
  }
})

/** Default settings of a fresh v0.2 state. */
const DEFAULT_SETTINGS = {
  plan: 'go',
  activeMs: 30_000,
  idleMs: 30_000,
  fallbackMs: 300_000,
  catalogAutoRefresh: true,
  catalogIntervalMs: 3_600_000,
  newWindowDays: 7,
  alertSound: true,
}

/** Default client preferences of a fresh state. */
const DEFAULT_PREFS = {
  selected: null,
  columns: ['cost', 'context', 'maxOutput', 'input', 'reasoning'],
  catalogExpanded: false,
  newNoticeAck: [],
}

test('defaultState has the v1 shape', () => {
  const now = new Date('2026-11-21T10:00:00.000Z')
  const state = defaultState(now)
  assert.deepEqual(state, {
    version: STATE_VERSION,
    settings: DEFAULT_SETTINGS,
    prefs: DEFAULT_PREFS,
    catalog: null,
    usage: null,
    ledger: { days: {}, lastUsed: {} },
    account: null,
    alerts: { ack: {}, sound: {} },
    usageSync: {
      lastTrigger: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastDurationMs: null,
      recent: [],
    },
    updatedAt: now.toISOString(),
  })
})

test('normalizeState validates and deep-copies a complete state', () => {
  const now = new Date('2026-11-21T10:00:00.000Z')
  const ledger = {
    days: { '2026-11-21': { 'opencode-go/sonnet': { requests: 2, inputTokens: 100 } } },
    lastUsed: { 'opencode-go/sonnet': '2026-11-21T09:00:00.000Z' },
  }
  const input = {
    version: STATE_VERSION,
    settings: { plan: 'go-plus', activeMs: 30_000, idleMs: 120_000 },
    catalog: validCatalog(),
    usage: validUsage(),
    ledger,
    updatedAt: '2026-11-21T09:30:00.000Z',
    unknownTopLevel: 'dropped',
    apiKey: 'sk-should-never-be-stored',
  }
  const normalized = normalizeState(input, now)
  assert.deepEqual(Object.keys(normalized).sort(), [
    'account',
    'alerts',
    'catalog',
    'ledger',
    'prefs',
    'settings',
    'updatedAt',
    'usage',
    'usageSync',
    'version',
  ])
  assert.equal(normalized.version, STATE_VERSION)
  assert.deepEqual(normalized.settings, {
    ...DEFAULT_SETTINGS,
    plan: 'go-plus',
    activeMs: 30_000,
    idleMs: 120_000,
  })
  assert.deepEqual(normalized.prefs, DEFAULT_PREFS)
  assert.equal(normalized.account, null)
  assert.deepEqual(normalized.alerts, { ack: {}, sound: {} })
  assert.deepEqual(normalized.usageSync, {
    lastTrigger: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    lastDurationMs: null,
    recent: [],
  })
  assert.equal(normalized.catalog.models[0].name, 'Sonnet')
  assert.deepEqual(normalized.usage, validUsage())
  assert.equal(normalized.ledger.days['2026-11-21']['opencode-go/sonnet'].requests, 2)
  assert.equal(normalized.ledger.days['2026-11-21']['opencode-go/sonnet'].estimatedAllowanceUsd, 0)
  assert.ok(!('unknownTopLevel' in normalized))
  assert.ok(!JSON.stringify(normalized).includes('sk-should-never-be-stored'))

  // Detached both ways.
  input.catalog.models[0].name = 'mutated-input'
  assert.equal(normalized.catalog.models[0].name, 'Sonnet')
  normalized.catalog.models[0].name = 'mutated-output'
  assert.equal(input.catalog.models[0].name, 'mutated-input')

  // Failure-only usage snapshots are preserved for the UI.
  const failureOnly = normalizeState({
    version: STATE_VERSION,
    usage: { failure: { code: ERRORS.NETWORK, message: 'Could not reach OpenCode' } },
  }, now)
  assert.equal(failureOnly.usage.fetchedAt, null)
  assert.equal(failureOnly.usage.usage, null)
  assert.equal(failureOnly.usage.failure.code, ERRORS.NETWORK)
})

test('normalizeState rejects unsupported or malformed sections', () => {
  const now = new Date('2026-11-21T10:00:00.000Z')
  const valid = {
    version: STATE_VERSION,
    settings: { plan: 'go', activeMs: 60_000, idleMs: 60_000 },
    catalog: null,
    usage: null,
    ledger: { days: {}, lastUsed: {} },
    updatedAt: now.toISOString(),
  }
  for (const bad of [null, [], 'state', 42]) {
    assert.throws(() => normalizeState(bad, now), /invalid-state/)
  }
  const cases = [
    { ...valid, version: 2 },
    { ...valid, version: STATE_VERSION, settings: { plan: 'pro', activeMs: 60_000, idleMs: 60_000 } },
    { ...valid, settings: { plan: 'go', activeMs: 4_999, idleMs: 60_000 } },
    { ...valid, settings: { plan: 'go', activeMs: 60_000, idleMs: 600_001 } },
    { ...valid, settings: { plan: 'go', activeMs: 5_000.5, idleMs: 60_000 } },
    { ...valid, settings: [] },
    { ...valid, catalog: { fetchedAt: 'nope', models: [] } },
    { ...valid, catalog: { fetchedAt: now.toISOString(), models: 'nope' } },
    { ...valid, catalog: 'nope' },
    { ...valid, usage: { fetchedAt: 'nope', usage: {} } },
    { ...valid, usage: { fetchedAt: now.toISOString(), usage: { rolling: { percent: 101 } } } },
    { ...valid, usage: { fetchedAt: now.toISOString(), failure: 'nope' } },
    { ...valid, ledger: 'nope' },
    { ...valid, updatedAt: 'not-a-date' },
  ]
  for (const state of cases) {
    assert.throws(() => normalizeState(state, now), /invalid-state/, JSON.stringify(state))
  }
  // Missing sections fall back to defaults rather than throwing.
  const minimal = normalizeState({ version: STATE_VERSION }, now)
  assert.deepEqual(minimal.settings, DEFAULT_SETTINGS)
  assert.equal(minimal.catalog, null)
  assert.equal(minimal.usage, null)
  assert.equal(minimal.account, null)
  assert.deepEqual(minimal.prefs, DEFAULT_PREFS)
  assert.deepEqual(minimal.ledger, { days: {}, lastUsed: {} })
  assert.equal(minimal.updatedAt, now.toISOString())
})

test('normalizeState caps and sanitizes stored catalog/ledger data', () => {
  const now = new Date('2026-11-21T10:00:00.000Z')
  const models = Array.from({ length: 250 }, (_, index) => ({
    id: `model-${index}`,
    type: 'chat',
    contextWindow: -5,
    maxOutputTokens: 0,
    input: ['text', 'bogus'],
    cost: { input: Number.NaN, output: 2, cacheRead: 'x', cacheWrite: 1 },
    monthlyUsage: { go: -1 },
    privacy: { training: 'yes' },
    secretField: 'sk-nope',
  }))
  const normalized = normalizeState({
    version: STATE_VERSION,
    catalog: { fetchedAt: now.toISOString(), models },
    ledger: {
      days: {
        '2026-11-21': {
          'model-1': { requests: -1, inputTokens: 10, outputTokens: Number.NaN, estimatedAllowanceUsd: -2 },
          'bad\u0000model': { requests: 1 },
        },
        'not-a-day': { 'model-2': { requests: 1 } },
      },
      lastUsed: { 'model-1': now.toISOString(), 'bad\u0000key': now.toISOString() },
    },
  }, now)
  assert.equal(normalized.catalog.models.length, 200)
  assert.equal(normalized.catalog.models[0].contextWindow, 1_000_000)
  assert.equal(normalized.catalog.models[0].maxOutputTokens, 128_000)
  assert.deepEqual(normalized.catalog.models[0].input, ['text'])
  assert.deepEqual(normalized.catalog.models[0].cost, {
    input: 0,
    output: 2,
    cacheRead: null,
    cacheWrite: 1,
    multipliers: null,
  })
  assert.deepEqual(normalized.catalog.models[0].monthlyUsage, {
    go: null,
    'go-plus': null,
    'go-teams': null,
  })
  assert.deepEqual(normalized.catalog.models[0].privacy, {
    training: null,
    zdr: null,
    limitedRegions: null,
  })
  assert.ok(!JSON.stringify(normalized).includes('sk-nope'))
  assert.equal(normalized.ledger.days['2026-11-21']['model-1'].requests, 0)
  assert.equal(normalized.ledger.days['2026-11-21']['model-1'].inputTokens, 10)
  assert.equal(normalized.ledger.days['2026-11-21']['model-1'].estimatedAllowanceUsd, 0)
  assert.equal(normalized.ledger.days['not-a-day'], undefined)
  assert.equal(normalized.ledger.days['2026-11-21']['bad\u0000model'], undefined)
  assert.deepEqual(Object.keys(normalized.ledger.lastUsed), ['model-1'])
  assert.ok(LEDGER_RETAIN_DAYS > 0)
})

test('StateStore loads defaults when no state file exists', async () => {
  const filePath = await freshStatePath()
  const store = new StateStore({ filePath, now: () => new Date('2026-11-21T10:00:00.000Z') })
  assert.equal(store.get().version, STATE_VERSION)
  assert.deepEqual(store.get().settings, DEFAULT_SETTINGS)
  const loaded = await store.load()
  assert.equal(loaded, store.get())
  assert.equal(loaded.updatedAt, '2026-11-21T10:00:00.000Z')
})

test('StateStore persists patches atomically and reloads them', async () => {
  const filePath = await freshStatePath()
  const now = new Date('2026-11-21T10:00:00.000Z')
  const store = new StateStore({ filePath, now: () => now, debounceMs: 0 })
  await store.load()
  const next = store.update(current => ({
    settings: { ...current.settings, plan: 'go-plus' },
    updatedAt: now.toISOString(),
  }))
  assert.equal(next.settings.plan, 'go-plus')
  await store.flush()
  const saved = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(saved.version, STATE_VERSION)
  assert.equal(saved.settings.plan, 'go-plus')
  assert.equal(saved.updatedAt, now.toISOString())
  if (process.platform !== 'win32') {
    const { stat } = nodeFs
    const info = await stat(filePath)
    assert.equal(info.mode & 0o777, 0o600)
  }

  const reloaded = await new StateStore({ filePath, now: () => now }).load()
  assert.deepEqual(reloaded.settings, saved.settings)
  assert.deepEqual(reloaded.ledger, saved.ledger)
  await store.close()
})

test('StateStore.update accepts a complete next state and keeps undefined as no-op', async () => {
  const filePath = await freshStatePath()
  const now = () => new Date('2026-11-21T10:00:00.000Z')
  const store = new StateStore({ filePath, now })
  await store.load()
  const current = store.get()
  assert.equal(store.update(() => undefined), current)
  const complete = {
    ...current,
    settings: {
      ...current.settings,
      plan: 'go-teams',
      activeMs: 30_000,
      idleMs: 60_000,
    },
  }
  const result = store.update(() => complete)
  assert.deepEqual(result, complete)
  assert.equal(result.settings.plan, 'go-teams')
  assert.throws(() => store.update(() => ({ version: STATE_VERSION, settings: { plan: 'nope', activeMs: 60_000, idleMs: 60_000 } })), /invalid-state/)
  assert.throws(() => store.update(() => [1, 2, 3]), /invalid-state/)
  await store.close()
  assert.throws(() => store.update(() => ({})), /closed/)
})

test('StateStore quarantines corrupt state files and starts from defaults', async () => {
  const filePath = await freshStatePath()
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, 'this is not json', 'utf8')
  const store = new StateStore({ filePath, now: () => new Date('2026-11-21T10:00:00.000Z') })
  const state = await store.load()
  assert.equal(state.version, STATE_VERSION)
  assert.deepEqual(state.ledger, { days: {}, lastUsed: {} })
  const files = await readdir(path.dirname(filePath))
  assert.ok(files.some(name => name.includes('.corrupt-')), files.join(','))
  assert.equal(files.includes(path.basename(filePath)), false)
})

test('StateStore quarantines oversized and semantically invalid files', async () => {
  const oversizedPath = await freshStatePath()
  await mkdir(path.dirname(oversizedPath), { recursive: true })
  await writeFile(oversizedPath, Buffer.alloc(2 * 1024 * 1024 + 8, 0x61))
  const oversizedStore = new StateStore({ filePath: oversizedPath })
  assert.equal((await oversizedStore.load()).version, STATE_VERSION)
  assert.ok((await readdir(path.dirname(oversizedPath))).some(name => name.includes('.corrupt-')))

  const versionPath = await freshStatePath()
  await mkdir(path.dirname(versionPath), { recursive: true })
  await writeFile(versionPath, JSON.stringify({ version: 99, settings: {} }), 'utf8')
  const versionStore = new StateStore({ filePath: versionPath })
  assert.equal((await versionStore.load()).version, STATE_VERSION)
  assert.ok((await readdir(path.dirname(versionPath))).some(name => name.includes('.corrupt-')))
})

test('StateStore never writes key-like content and records write failures', async () => {
  const filePath = await freshStatePath()
  const now = () => new Date('2026-11-21T10:00:00.000Z')
  const store = new StateStore({ filePath, now, debounceMs: 60_000 })
  await store.load()
  store.update(current => ({
    ...current,
    settings: { ...current.settings, apiKey: 'sk-test-secret-value', token: 'sk-test-secret-value' },
    apiKey: 'sk-test-secret-value',
  }))
  await store.flush()
  const text = await readFile(filePath, 'utf8')
  assert.ok(!text.includes('sk-test-secret-value'))
  assert.ok(!JSON.stringify(store.get()).includes('sk-test-secret-value'))
  await store.close()

  const failingPath = await freshStatePath()
  let attempts = 0
  const failingFs = {
    ...nodeFs,
    writeFile: async () => {
      attempts += 1
      const error = new Error('disk full')
      error.code = 'ENOSPC'
      throw error
    },
  }
  const failingStore = new StateStore({ filePath: failingPath, fsImpl: failingFs, debounceMs: 0 })
  await failingStore.load()
  failingStore.update(current => ({ settings: { ...current.settings, plan: 'go-plus' } }))
  await assert.rejects(failingStore.flush(), /disk full/)
  assert.equal(attempts > 0, true)
  assert.equal(failingStore.lastWriteError?.code, 'ENOSPC')
})

test('StateStore.close flushes pending debounced writes and resolves', async () => {
  const filePath = await freshStatePath()
  const store = new StateStore({ filePath, debounceMs: 60_000 })
  await store.load()
  store.update(current => ({ settings: { ...current.settings, plan: 'go-plus' } }))
  const closing = store.close()
  assert.ok(closing instanceof Promise)
  await closing
  const saved = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(saved.settings.plan, 'go-plus')
})

test('normalizeState bounds prefs, account and alert bookkeeping', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const normalized = normalizeState({
    version: STATE_VERSION,
    prefs: {
      selected: ['a', 'a', 'bad\u0000id', 'b', 42],
      newNoticeAck: ['a', 'a', 'bad\u0000id', 'b', 42],
      columns: ['price', 'nope', 'price', 'input'],
      catalogExpanded: true,
      secret: 'sk-nope',
    },
    catalog: {
      fetchedAt: now.toISOString(),
      models: [{ id: 'a', type: 'chat', releaseDate: '2026-12-12', status: 'beta', multiplierFactors: [0.5, 2] }],
      seen: { a: '2026-12-11T00:00:00.000Z' },
    },
    account: {
      fetchedAt: now.toISOString(),
      workspaceName: 'Personal',
      keyPrefix: 'oc_sk_23def9a228d4',
      expiresAt: '2026-12-14T06:41:50.000Z',
      permissions: 'read',
      scopes: ['models:read', 'bad scope'],
      failure: null,
      email: 'someone@example.com',
      userId: 'user_123',
    },
    alerts: {
      ack: { rolling: { threshold: 90, resetsAt: '2026-12-14T00:00:00.000Z' }, weekly: { threshold: 85 } },
      sound: { monthly: { threshold: 80, resetsAt: null }, bogus: { threshold: 80 } },
    },
  }, now)

  assert.deepEqual(normalized.prefs, {
    selected: ['a', 'b'],
    columns: ['cost', 'input', 'context', 'maxOutput', 'reasoning'],
    catalogExpanded: true,
    newNoticeAck: ['a', 'b'],
  })
  assert.deepEqual(normalized.catalog.seen, { a: '2026-12-11T00:00:00.000Z' })
  assert.equal(normalized.catalog.models[0].releaseDate, '2026-12-12')
  assert.equal(normalized.catalog.models[0].status, 'beta')
  assert.deepEqual(normalized.catalog.models[0].multiplierFactors, [0.5, 2])
  assert.deepEqual(normalized.account, {
    fetchedAt: now.toISOString(),
    workspaceName: 'Personal',
    expiresAt: '2026-12-14T06:41:50.000Z',
    permissions: 'read',
    scopes: ['models:read'],
    failure: null,
  })
  const accountText = JSON.stringify(normalized.account)
  assert.equal(accountText.includes('someone@example.com'), false)
  assert.equal(accountText.includes('user_123'), false)
  assert.equal(accountText.includes('oc_sk_'), false)
  assert.deepEqual(normalized.alerts, {
    ack: { rolling: { threshold: 90, resetsAt: '2026-12-14T00:00:00.000Z' } },
    sound: { monthly: { threshold: 80, resetsAt: null } },
  })
  assert.ok(!JSON.stringify(normalized).includes('sk-nope'))
})

test('normalizeState keeps an explicitly empty selection and rejects bad settings', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const normalized = normalizeState({
    version: STATE_VERSION,
    prefs: { selected: [], columns: [], catalogExpanded: false },
    settings: { plan: 'go', activeMs: 60_000, idleMs: 60_000, newWindowDays: 31 },
  }, now)
  assert.deepEqual(normalized.prefs.selected, [])
  assert.deepEqual(normalized.prefs.columns, ['cost', 'context', 'maxOutput', 'input', 'reasoning'])
  assert.equal(normalized.settings.newWindowDays, 31)

  for (const settings of [
    { plan: 'go', activeMs: 60_000, idleMs: 60_000, newWindowDays: 0 },
    { plan: 'go', activeMs: 60_000, idleMs: 60_000, newWindowDays: 32 },
    { plan: 'go', activeMs: 60_000, idleMs: 60_000, catalogIntervalMs: 359_999 },
    { plan: 'go', activeMs: 60_000, idleMs: 60_000, catalogIntervalMs: 86_400_001 },
    { plan: 'go', activeMs: 60_000, idleMs: 60_000, catalogIntervalMs: 1.5 },
  ]) {
    assert.throws(() => normalizeState({ version: STATE_VERSION, settings }, now), /invalid-state/)
  }
})

test('a v0.1 state file upgrades with defaults for the new sections', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const legacy = {
    version: STATE_VERSION,
    settings: { plan: 'go-plus', activeMs: 60_000, idleMs: 60_000 },
    catalog: { fetchedAt: now.toISOString(), models: [{ id: 'legacy', type: 'chat' }] },
    usage: validUsage(),
    ledger: { days: {}, lastUsed: {} },
    updatedAt: now.toISOString(),
  }
  const normalized = normalizeState(legacy, now)
  assert.equal(normalized.settings.plan, 'go-plus')
  assert.equal(normalized.settings.catalogAutoRefresh, true)
  assert.equal(normalized.settings.catalogIntervalMs, 3_600_000)
  assert.equal(normalized.settings.newWindowDays, 7)
  assert.equal(normalized.settings.alertSound, true)
  assert.equal(normalized.prefs.selected, null)
  assert.deepEqual(normalized.catalog.seen, {})
  assert.equal(normalized.catalog.baselineAt, null)
  assert.equal(normalized.account, null)
  assert.deepEqual(normalized.alerts, { ack: {}, sound: {} })
})

test('normalizeState migrates the legacy price column to the merged cost column', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const migrated = normalizeState({
    version: STATE_VERSION,
    prefs: { columns: ['maxOutput', 'context', 'input', 'reasoning', 'price'] },
  }, now)
  assert.deepEqual(migrated.prefs.columns, ['cost', 'maxOutput', 'context', 'input', 'reasoning'])

  // A user-chosen order that already contains `cost` is preserved.
  const customized = normalizeState({
    version: STATE_VERSION,
    prefs: { columns: ['input', 'cost', 'reasoning'] },
  }, now)
  assert.deepEqual(customized.prefs.columns, ['input', 'cost', 'reasoning', 'context', 'maxOutput'])
})

test('normalizeState keeps model ids up to 200 characters and rejects dangerous keys', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const longId = 'm'.repeat(150)
  const seen = { [longId]: now.toISOString() }
  // A literal `__proto__:` would set the prototype instead of creating an own
  // key, so define it explicitly to exercise the guard.
  Object.defineProperty(seen, '__proto__', { value: now.toISOString(), enumerable: true })
  const normalized = normalizeState({
    version: STATE_VERSION,
    prefs: { selected: [longId, '__proto__', 'constructor', 'prototype'] },
    catalog: { fetchedAt: now.toISOString(), models: [], seen },
  }, now)
  assert.deepEqual(normalized.prefs.selected, [longId])
  assert.deepEqual(Object.keys(normalized.catalog.seen), [longId])
})
