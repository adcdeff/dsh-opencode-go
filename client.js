/**
 * dsh-opencode-go — browser Client half.
 *
 * A single self-contained browser module loaded by the DSH Client module
 * loader (`window.__ModuleLoader__.load`). It registers
 *
 *   - `sidebar.footer.action` (id `opencode-go`): the compact OpenCode Go
 *     usage card above the sidebar Settings row (full card when the sidebar
 *     is wide, 36x36 ring gauge on the 56px rail), and
 *   - `shell.overlay` (id `opencode-go.detail`): the centered detail dialog.
 *
 * The module talks to the Host half only through same-origin `/opencode-go/*`
 * JSON routes. It imports only the platform `react` singleton — no DOM
 * renderer package, no host UI primitives, no build step, no JSX. All copy
 * lives in the inline `en` / `zh` dictionaries; all chrome colors come from
 * `--dsw-alias-*` theme tokens. No secret is ever logged or kept in React
 * state after submission; the Host only returns a masked preview.
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-go',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const Fragment = React.Fragment
    const useCallback = React.useCallback
    const useEffect = React.useEffect
    const useId = React.useId
    const useMemo = React.useMemo
    const useRef = React.useRef
    const useState = React.useState
    const useSyncExternalStore = React.useSyncExternalStore

    // ==================================================================
    // Section 1 — Constants mirrored from the Host (no host imports)
    // ==================================================================

    /** Locale namespace owning every string rendered by this module. */
    const NS = 'opencode-go'

    /** Same-origin Host routes. Relative paths only; the page cookie authenticates. */
    const ROUTES = Object.freeze({
      status: '/opencode-go/status',
      detail: '/opencode-go/detail',
      key: '/opencode-go/key',
      settings: '/opencode-go/settings',
      refresh: '/opencode-go/refresh',
      provider: '/opencode-go/provider',
      export: '/opencode-go/export',
      ledgerClear: '/opencode-go/ledger/clear',
    })

    /** Status polling cadence while the dialog is closed. */
    const STATUS_POLL_MS = 15_000
    /** Detail polling cadence while the dialog is open. */
    const DETAIL_POLL_MS = 30_000
    /** Client-side timeout for one Host request. */
    const REQUEST_TIMEOUT_MS = 20_000

    /** Fixed official export range. */
    const EXPORT_RANGE = '30d'

    /** Supported Go plans (mirrors the Host). */
    const PLANS = Object.freeze(['go', 'go-plus', 'go-teams'])
    /** Short plan chips shown in the card and dialog header. */
    const PLAN_CHIPS = Object.freeze({ go: 'GO', 'go-plus': 'GO+', 'go-teams': 'TEAMS' })

    /** Interval bounds for the settings form, in seconds. */
    const MIN_INTERVAL_SEC = 5
    const MAX_INTERVAL_SEC = 600
    const DEFAULT_INTERVAL_SEC = 60

    /** Key length bounds accepted by the Host. */
    const MIN_KEY_LENGTH = 8
    const MAX_KEY_LENGTH = 512

    /** Provider identity shown by the manual-setup fallback. */
    const PROVIDER_ID = 'opencode-go'
    const PROVIDER_DISPLAY_NAME = 'OpenCode Go'
    const CHAT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'
    const CREDENTIAL_REF = 'OPENCODE_GO_API_KEY'
    const CONSOLE_URL = 'https://opencode.ai/console'

    /** Meter keys in display order. */
    const METER_KEYS = Object.freeze(['rolling', 'weekly', 'monthly'])

    /** Stable error codes the Host may return. Unknown codes are generic. */
    const KNOWN_ERROR_CODES = Object.freeze([
      'not-configured',
      'key-invalid',
      'key-forbidden',
      'subscription-required',
      'rate-limited',
      'network-error',
      'timeout',
      'upstream-error',
      'invalid-response',
      'provider-missing',
      'provider-unwritable',
      'provider-conflict',
      'settings-conflict',
      'settings-unavailable',
      'credentials-unavailable',
      'catalog-unavailable',
      'usage-export-forbidden',
      'usage-export-unavailable',
      'bad-request',
      'unsupported-media-type',
      'payload-too-large',
      'method-not-allowed',
      'unauthorized',
      'forbidden',
      'not-found',
      'internal-error',
    ])
    const KNOWN_ERROR_SET = new Set(KNOWN_ERROR_CODES)

    /** Theme token per meter tone. */
    const TONE_COLOR = Object.freeze({
      ok: 'var(--dsw-alias-brand-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      muted: 'var(--dsw-alias-label-tertiary)',
    })

    /** Focusable candidates used by the dialog focus trap. */
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), '
      + 'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

    // ==================================================================
    // Section 2 — Dictionaries (en, zh). Keys are stable; both locales
    // carry the same key set. {name} placeholders are interpolated by t().
    // ==================================================================

    const en = {
      'common.cancel': 'Cancel',
      'common.confirm': 'Confirm',
      'common.close': 'Close',
      'common.dismiss': 'Dismiss',
      'common.working': 'Working…',
      'common.refresh': 'Refresh',
      'common.search': 'Search',
      'common.na': '—',
      'common.unavailable': 'unavailable',
      'common.resetsAt': 'resets {time}',
      'common.yes': 'Yes',
      'common.no': 'No',
      'common.copy': 'Copy',
      'common.copied': 'Copied',
      'common.copyFailed': 'Copy failed',
      'time.now': 'just now',
      'time.seconds': '{n}s ago',
      'time.minutes': '{n}m ago',
      'time.hours': '{n}h ago',
      'time.days': '{n}d ago',
      'plan.go': 'Go',
      'plan.go-plus': 'Go Plus',
      'plan.go-teams': 'Go Teams',
      'card.title': 'OpenCode Go',
      'card.updated': 'Updated {age}',
      'card.updateFailed': 'Update failed',
      'card.checking': 'Checking…',
      'card.connect': 'Connect OpenCode Go',
      'card.setupAction': 'Set up',
      'card.loading': 'Loading usage',
      'card.openDetail': 'Open OpenCode Go details',
      'rail.loading': 'OpenCode Go usage is loading',
      'rail.unconfigured': 'OpenCode Go is not connected',
      'rail.summary': 'OpenCode Go usage — {meters}',
      'meter.rolling': '5h',
      'meter.weekly': 'Week',
      'meter.monthly': 'Month',
      'meter.rollingLong': '5-hour',
      'meter.weeklyLong': 'Weekly',
      'meter.monthlyLong': 'Monthly',
      'meter.statusOk': 'OK',
      'meter.statusRateLimited': 'Rate limited',
      'meter.statusUnknown': 'Unknown',
      'meter.progressAria': '{label} usage: {percent}%',
      'meter.progressNoDataAria': '{label} usage unavailable',
      'meter.rateLimitedAria': '{label} usage is rate limited',
      'meter.unknownPercent': '—',
      'detail.closeAria': 'Close OpenCode Go details',
      'detail.refreshAria': 'Refresh OpenCode Go usage',
      'detail.updated': 'Updated {age}',
      'detail.updatedUnknown': 'Not updated yet',
      'detail.loading': 'Loading OpenCode Go details…',
      'detail.loadError': 'Could not load details.',
      'detail.retry': 'Retry',
      'detail.failure': 'OpenCode reported an error: {reason}.',
      'detail.retryAfter': 'Retry in about {seconds}s.',
      'detail.version': 'v{version}',
      'detail.metersHeading': 'Usage meters',
      'detail.modelsHeading': 'Per-model usage',
      'detail.catalogHeading': 'Model catalog',
      'detail.settingsHeading': 'Settings',
      'detail.diagnosticsHeading': 'Provider diagnostics',
      'detail.footer': 'Percentages and model limits come from OpenCode’s official API. '
        + 'Per-model spend is a local estimate from DSH token usage × official prices. '
        + 'The official export is workspace-wide and needs Usage › Read.',
      'meterNote.rolling': 'The 5-hour meter covers a rolling window and draws from 20% of the monthly allowance.',
      'meterNote.weekly': 'The weekly meter draws from 50% of the monthly allowance.',
      'meterNote.weeklyReset': 'The weekly window resets Monday 00:00 UTC.',
      'meterNote.monthly': 'The monthly meter resets with the billing cycle shown in the OpenCode console.',
      'meterCard.reset': 'Resets {time}',
      'meterCard.noReset': 'Reset time unknown',
      'meterCard.status': 'Status: {status}',
      'setup.title': 'Connect OpenCode Go',
      'setup.body': 'Paste an OpenCode Go API key to enable usage tracking and the OpenCode Go model provider.',
      'setup.keyLabel': 'API key',
      'setup.keyPlaceholder': 'oc_…',
      'setup.showKey': 'Show',
      'setup.hideKey': 'Hide',
      'setup.save': 'Save key',
      'setup.saving': 'Saving…',
      'setup.security': 'Stored in the DSH credential store. The key is never sent to this page or to a third party.',
      'setup.console': 'Create or manage keys at',
      'setup.consoleHint': 'Open this URL in the OpenCode console; nothing is fetched automatically.',
      'setup.keyTooShort': 'That key looks too short. Paste the full key from the OpenCode console.',
      'setup.keyFormat': 'Remove quotes, spaces, or surrounding NAME=value text; paste only the key itself.',
      'setup.error': 'Could not save the key.',
      'key.manage': 'Key',
      'key.masked': 'Stored key',
      'key.source': 'Source',
      'key.sourceFile': 'DSH credential store',
      'key.sourceEnv': 'Environment variable',
      'key.sourceUnknown': 'Unknown',
      'key.replace': 'Replace key',
      'key.remove': 'Remove key',
      'key.removeConfirm': 'Remove the stored key? Usage updates stop until you add a new key.',
      'key.notConfigured': 'No key stored',
      'key.configuredNoPreview': 'Configured (no preview available)',
      'key.envManaged': 'This key comes from the environment. Change or remove that environment variable to replace it.',
      'notice.keySaved': 'Key saved.',
      'notice.keySavedWarnings': 'Key saved, but some setup steps reported warnings. Review diagnostics.',
      'notice.keyRemoved': 'Key removed.',
      'notice.settingsSaved': 'Settings saved.',
      'notice.usageRefreshed': 'Usage refreshed.',
      'notice.catalogRefreshed': 'Model catalog refreshed.',
      'notice.providerModelsRefreshed': 'Provider model list refreshed.',
      'notice.providerEnsured': 'Provider entry is in place.',
      'notice.providerRemoved': 'Provider entry removed.',
      'notice.ledgerCleared': 'Local history cleared.',
      'notice.exportFetched': 'Official export fetched.',
      'models.toggleLocal': 'Local tracked',
      'models.toggleOfficial': 'Official export',
      'models.searchPlaceholder': 'Search models',
      'models.fetchExport': 'Fetch official export (30d)',
      'models.fetchingExport': 'Fetching export…',
      'models.exportForbiddenHint': 'Requires Usage › Read (Full access, Read only, or Custom key).',
      'models.officialNote': 'Workspace-wide and includes other clients.',
      'models.officialDisabled': 'Fetch the official export to compare.',
      'models.emptyLocal': 'No local usage recorded yet.',
      'models.emptyOfficial': 'No rows in the official export.',
      'models.emptySearch': 'No models match this search.',
      'models.colModel': 'Model',
      'models.colLimit': 'Monthly limit',
      'models.colToday': 'Today',
      'models.colRequests30': '30-day requests',
      'models.colTokens30': '30-day input / output',
      'models.colAllowance': '30-day est. allowance',
      'models.colLastUsed': 'Last used',
      'models.colRequests': 'Requests',
      'models.colInputTokens': 'Input tokens',
      'models.colOutputTokens': 'Output tokens',
      'models.colCost': 'Cost',
      'models.todayCell': '{requests} req · in {input} · out {output}',
      'models.tokensCell': 'in {input} · out {output}',
      'models.limitPlan': 'Monthly limit · {plan}',
      'models.totalRow': 'Total',
      'models.never': 'Never',
      'models.exportMeta': 'Exported {time}',
      'models.localMeta': 'Local ledger · {days} days',
      'catalog.count': '{count} models',
      'catalog.fetchedAt': 'Fetched {time}',
      'catalog.never': 'Not fetched yet',
      'catalog.refresh': 'Refresh catalog',
      'catalog.refreshing': 'Refreshing…',
      'catalog.searchPlaceholder': 'Search catalog',
      'catalog.empty': 'The model catalog is not available yet.',
      'catalog.colModel': 'Model',
      'catalog.colContext': 'Context',
      'catalog.colMaxOutput': 'Max output',
      'catalog.colInput': 'Input',
      'catalog.colReasoning': 'Reasoning',
      'catalog.colPrice': 'Price / 1M',
      'catalog.colLimit': 'Monthly limit',
      'catalog.colFree': 'Free',
      'catalog.free': 'Free',
      'catalog.price': '{input} in · {output} out',
      'modality.text': 'Text',
      'modality.image': 'Image',
      'modality.audio': 'Audio',
      'modality.video': 'Video',
      'modality.document': 'Document',
      'modality.unknown': 'Other',
      'settings.plan': 'Plan',
      'settings.planHint': 'Limits and meter notes follow the selected plan.',
      'settings.activeInterval': 'Active poll interval',
      'settings.idleInterval': 'Idle confirmation interval',
      'settings.secondsUnit': 'seconds',
      'settings.save': 'Save settings',
      'settings.saving': 'Saving…',
      'settings.intervalRange': 'Enter a whole number of seconds between 5 and 600.',
      'settings.unavailable': 'This Host does not expose the settings service; use the manual setup values below.',
      'diag.provider': 'Provider entry',
      'diag.providerMissing': 'The llm-pi-ai provider entry is missing. Use Ensure provider or the manual setup values.',
      'diag.endpoint': 'Provider endpoint',
      'diag.endpointOfficial': 'Official',
      'diag.endpointEdited': 'Edited away from the official endpoint; usage data may be unreliable.',
      'diag.settingsNs': 'Settings namespace',
      'diag.modelCount': 'Models in provider',
      'diag.ensure': 'Ensure provider',
      'diag.refreshModels': 'Refresh provider models',
      'diag.refreshModelsConfirm': 'Fetch the official catalog and write it into the provider model list?',
      'diag.removeProvider': 'Remove provider',
      'diag.removeProviderConfirm': 'Remove the llm-pi-ai provider entry? The stored key is kept.',
      'manual.title': 'Manual setup',
      'manual.body': 'The Host could not apply these values automatically. Add this provider in DSH settings:',
      'manual.providerId': 'Provider ID',
      'manual.displayName': 'Display name',
      'manual.baseUrl': 'Base URL',
      'manual.protocol': 'API protocol',
      'manual.protocolValue': 'OpenAI Chat Completions',
      'manual.credentialRef': 'API key reference',
      'manual.models': 'Model IDs',
      'manual.copy': 'Copy values',
      'manual.copied': 'Copied the setup values.',
      'manual.copyFailed': 'Could not copy automatically; select the values above.',
      'ledger.clear': 'Clear local history',
      'ledger.clearConfirm': 'Delete the local per-model history? This cannot be undone.',
      'errors.not-configured': 'No API key is configured.',
      'errors.key-invalid': 'OpenCode rejected this key.',
      'errors.key-forbidden': 'This key is not allowed to access OpenCode Go.',
      'errors.subscription-required': 'This account has no active OpenCode Go subscription.',
      'errors.rate-limited': 'OpenCode is rate limiting requests. Try again shortly.',
      'errors.network-error': 'Could not reach the Host.',
      'errors.timeout': 'The request timed out.',
      'errors.upstream-error': 'OpenCode returned an error.',
      'errors.invalid-response': 'OpenCode returned an unexpected response.',
      'errors.provider-missing': 'The model provider is not configured.',
      'errors.provider-unwritable': 'The provider settings could not be written.',
      'errors.provider-conflict': 'The provider conflicts with an existing entry.',
      'errors.settings-conflict': 'Settings changed elsewhere; reload and try again.',
      'errors.settings-unavailable': 'Settings are unavailable in this Host.',
      'errors.credentials-unavailable': 'The credential store is unavailable.',
      'errors.catalog-unavailable': 'The model catalog is unavailable.',
      'errors.usage-export-forbidden': 'The key lacks the Usage › Read scope.',
      'errors.usage-export-unavailable': 'The official usage export is unavailable.',
      'errors.bad-request': 'The request was rejected.',
      'errors.unsupported-media-type': 'The request format was not accepted.',
      'errors.payload-too-large': 'The request was too large.',
      'errors.method-not-allowed': 'That action is not supported.',
      'errors.unauthorized': 'The page is not authorized; reload DSH.',
      'errors.forbidden': 'The Host refused this request.',
      'errors.not-found': 'The plugin route was not found; is the Host half loaded?',
      'errors.internal-error': 'Something went wrong in the Host.',
      'errors.unknown': 'Something went wrong.',
    }

    const zh = {
      'common.cancel': '取消',
      'common.confirm': '确认',
      'common.close': '关闭',
      'common.dismiss': '忽略',
      'common.working': '处理中…',
      'common.refresh': '刷新',
      'common.search': '搜索',
      'common.na': '—',
      'common.unavailable': '不可用',
      'common.resetsAt': '{time} 重置',
      'common.yes': '是',
      'common.no': '否',
      'common.copy': '复制',
      'common.copied': '已复制',
      'common.copyFailed': '复制失败',
      'time.now': '刚刚',
      'time.seconds': '{n} 秒前',
      'time.minutes': '{n} 分钟前',
      'time.hours': '{n} 小时前',
      'time.days': '{n} 天前',
      'plan.go': 'Go',
      'plan.go-plus': 'Go Plus',
      'plan.go-teams': 'Go Teams',
      'card.title': 'OpenCode Go',
      'card.updated': '{age}更新',
      'card.updateFailed': '更新失败',
      'card.checking': '正在检查…',
      'card.connect': '连接 OpenCode Go',
      'card.setupAction': '设置',
      'card.loading': '正在加载用量',
      'card.openDetail': '打开 OpenCode Go 详情',
      'rail.loading': '正在加载 OpenCode Go 用量',
      'rail.unconfigured': 'OpenCode Go 尚未连接',
      'rail.summary': 'OpenCode Go 用量 — {meters}',
      'meter.rolling': '5 小时',
      'meter.weekly': '周',
      'meter.monthly': '月',
      'meter.rollingLong': '5 小时',
      'meter.weeklyLong': '每周',
      'meter.monthlyLong': '每月',
      'meter.statusOk': '正常',
      'meter.statusRateLimited': '已限流',
      'meter.statusUnknown': '未知',
      'meter.progressAria': '{label}用量：{percent}%',
      'meter.progressNoDataAria': '{label}用量不可用',
      'meter.rateLimitedAria': '{label}用量已限流',
      'meter.unknownPercent': '—',
      'detail.closeAria': '关闭 OpenCode Go 详情',
      'detail.refreshAria': '刷新 OpenCode Go 用量',
      'detail.updated': '{age}更新',
      'detail.updatedUnknown': '尚未更新',
      'detail.loading': '正在加载 OpenCode Go 详情…',
      'detail.loadError': '无法加载详情。',
      'detail.retry': '重试',
      'detail.failure': 'OpenCode 返回错误：{reason}。',
      'detail.retryAfter': '约 {seconds} 秒后重试。',
      'detail.version': 'v{version}',
      'detail.metersHeading': '用量额度',
      'detail.modelsHeading': '按模型用量',
      'detail.catalogHeading': '模型目录',
      'detail.settingsHeading': '设置',
      'detail.diagnosticsHeading': '提供方诊断',
      'detail.footer': '百分比与模型额度来自 OpenCode 官方 API。按模型的花费是本地根据 DSH token 用量 × 官方价格估算的。'
        + '官方导出为工作区范围，需要「Usage › Read」权限。',
      'meterNote.rolling': '5 小时额度是滚动窗口，占用每月额度的 20%。',
      'meterNote.weekly': '每周额度占用每月额度的 50%。',
      'meterNote.weeklyReset': '每周窗口在周一 00:00 UTC 重置。',
      'meterNote.monthly': '每月额度按 OpenCode 控制台显示的计费周期重置。',
      'meterCard.reset': '{time} 重置',
      'meterCard.noReset': '重置时间未知',
      'meterCard.status': '状态：{status}',
      'setup.title': '连接 OpenCode Go',
      'setup.body': '粘贴 OpenCode Go API 密钥，即可启用用量统计和 OpenCode Go 模型提供方。',
      'setup.keyLabel': 'API 密钥',
      'setup.keyPlaceholder': 'oc_…',
      'setup.showKey': '显示',
      'setup.hideKey': '隐藏',
      'setup.save': '保存密钥',
      'setup.saving': '正在保存…',
      'setup.security': '密钥保存在 DSH 凭据存储中，不会发送到本页面或任何第三方。',
      'setup.console': '密钥创建与管理：',
      'setup.consoleHint': '请在 OpenCode 控制台打开该地址，页面不会自动请求。',
      'setup.keyTooShort': '密钥过短，请粘贴控制台中的完整密钥。',
      'setup.keyFormat': '请去掉引号、空格或前后的 NAME=value 文本，只粘贴密钥本身。',
      'setup.error': '保存密钥失败。',
      'key.manage': '密钥',
      'key.masked': '已保存的密钥',
      'key.source': '来源',
      'key.sourceFile': 'DSH 凭据库',
      'key.sourceEnv': '环境变量',
      'key.sourceUnknown': '未知',
      'key.replace': '更换密钥',
      'key.remove': '移除密钥',
      'key.removeConfirm': '移除已保存的密钥？在添加新密钥前，用量更新将停止。',
      'key.notConfigured': '尚未保存密钥',
      'key.configuredNoPreview': '已配置（没有可用的预览）',
      'key.envManaged': '该密钥来自环境变量。要更换或移除，请修改对应的环境变量。',
      'notice.keySaved': '密钥已保存。',
      'notice.keySavedWarnings': '密钥已保存，但部分配置步骤有警告，请查看诊断信息。',
      'notice.keyRemoved': '密钥已移除。',
      'notice.settingsSaved': '设置已保存。',
      'notice.usageRefreshed': '用量已刷新。',
      'notice.catalogRefreshed': '模型目录已刷新。',
      'notice.providerModelsRefreshed': '提供方模型列表已刷新。',
      'notice.providerEnsured': '提供方条目已就绪。',
      'notice.providerRemoved': '提供方条目已移除。',
      'notice.ledgerCleared': '本地历史已清除。',
      'notice.exportFetched': '官方导出已获取。',
      'models.toggleLocal': '本地记录',
      'models.toggleOfficial': '官方导出',
      'models.searchPlaceholder': '搜索模型',
      'models.fetchExport': '获取官方导出（30 天）',
      'models.fetchingExport': '正在获取导出…',
      'models.exportForbiddenHint': '需要「Usage › Read」权限（Full access、Read only 或 Custom key）。',
      'models.officialNote': '为工作区范围，包含其他客户端。',
      'models.officialDisabled': '获取官方导出后可对比。',
      'models.emptyLocal': '尚无本地用量记录。',
      'models.emptyOfficial': '官方导出中没有数据行。',
      'models.emptySearch': '没有匹配此搜索的模型。',
      'models.colModel': '模型',
      'models.colLimit': '每月额度',
      'models.colToday': '今日',
      'models.colRequests30': '30 天请求',
      'models.colTokens30': '30 天输入 / 输出',
      'models.colAllowance': '30 天估算额度',
      'models.colLastUsed': '最近使用',
      'models.colRequests': '请求',
      'models.colInputTokens': '输入 token',
      'models.colOutputTokens': '输出 token',
      'models.colCost': '费用',
      'models.todayCell': '{requests} 次 · 输入 {input} · 输出 {output}',
      'models.tokensCell': '输入 {input} · 输出 {output}',
      'models.limitPlan': '每月额度 · {plan}',
      'models.totalRow': '合计',
      'models.never': '从未',
      'models.exportMeta': '导出于 {time}',
      'models.localMeta': '本地账本 · {days} 天',
      'catalog.count': '{count} 个模型',
      'catalog.fetchedAt': '获取于 {time}',
      'catalog.never': '尚未获取',
      'catalog.refresh': '刷新目录',
      'catalog.refreshing': '正在刷新…',
      'catalog.searchPlaceholder': '搜索目录',
      'catalog.empty': '模型目录尚不可用。',
      'catalog.colModel': '模型',
      'catalog.colContext': '上下文',
      'catalog.colMaxOutput': '最大输出',
      'catalog.colInput': '输入模态',
      'catalog.colReasoning': '推理级别',
      'catalog.colPrice': '价格 / 百万 token',
      'catalog.colLimit': '每月额度',
      'catalog.colFree': '免费',
      'catalog.free': '免费',
      'catalog.price': '输入 {input} · 输出 {output}',
      'modality.text': '文本',
      'modality.image': '图像',
      'modality.audio': '音频',
      'modality.video': '视频',
      'modality.document': '文档',
      'modality.unknown': '其他',
      'settings.plan': '套餐',
      'settings.planHint': '额度与额度说明按所选套餐显示。',
      'settings.activeInterval': '活跃轮询间隔',
      'settings.idleInterval': '空闲确认间隔',
      'settings.secondsUnit': '秒',
      'settings.save': '保存设置',
      'settings.saving': '正在保存…',
      'settings.intervalRange': '请输入 5 到 600 之间的整数秒数。',
      'settings.unavailable': '此 Host 未提供设置服务，请使用下方的手动配置值。',
      'diag.provider': '提供方条目',
      'diag.providerMissing': '缺少 llm-pi-ai 提供方条目。请使用「确保提供方」或下方手动配置值。',
      'diag.endpoint': '提供方端点',
      'diag.endpointOfficial': '官方端点',
      'diag.endpointEdited': '已改为非官方端点，用量数据可能不可靠。',
      'diag.settingsNs': '设置命名空间',
      'diag.modelCount': '提供方模型数',
      'diag.ensure': '确保提供方',
      'diag.refreshModels': '刷新提供方模型',
      'diag.refreshModelsConfirm': '获取官方目录并写入提供方模型列表？',
      'diag.removeProvider': '移除提供方',
      'diag.removeProviderConfirm': '移除 llm-pi-ai 提供方条目？已保存的密钥会保留。',
      'manual.title': '手动配置',
      'manual.body': 'Host 无法自动应用这些值，请在 DSH 设置中添加此提供方：',
      'manual.providerId': '提供方 ID',
      'manual.displayName': '显示名称',
      'manual.baseUrl': '基础 URL',
      'manual.protocol': 'API 协议',
      'manual.protocolValue': 'OpenAI Chat Completions',
      'manual.credentialRef': 'API 密钥引用',
      'manual.models': '模型 ID',
      'manual.copy': '复制配置值',
      'manual.copied': '已复制配置值。',
      'manual.copyFailed': '无法自动复制，请手动选择上方的值。',
      'ledger.clear': '清除本地历史',
      'ledger.clearConfirm': '删除本地按模型历史？此操作无法撤销。',
      'errors.not-configured': '尚未配置 API 密钥。',
      'errors.key-invalid': 'OpenCode 拒绝了这个密钥。',
      'errors.key-forbidden': '该密钥无权访问 OpenCode Go。',
      'errors.subscription-required': '该账号没有有效的 OpenCode Go 订阅。',
      'errors.rate-limited': 'OpenCode 正在限流，请稍后再试。',
      'errors.network-error': '无法连接到 Host。',
      'errors.timeout': '请求超时。',
      'errors.upstream-error': 'OpenCode 返回了错误。',
      'errors.invalid-response': 'OpenCode 返回了无法识别的响应。',
      'errors.provider-missing': '模型提供方尚未配置。',
      'errors.provider-unwritable': '无法写入提供方设置。',
      'errors.provider-conflict': '提供方与现有条目冲突。',
      'errors.settings-conflict': '设置已在别处修改，请重新加载后再试。',
      'errors.settings-unavailable': '此 Host 无法使用设置服务。',
      'errors.credentials-unavailable': '凭据存储不可用。',
      'errors.catalog-unavailable': '模型目录不可用。',
      'errors.usage-export-forbidden': '密钥缺少「Usage › Read」权限。',
      'errors.usage-export-unavailable': '官方用量导出不可用。',
      'errors.bad-request': '请求被拒绝。',
      'errors.unsupported-media-type': '请求格式不被接受。',
      'errors.payload-too-large': '请求内容过大。',
      'errors.method-not-allowed': '不支持该操作。',
      'errors.unauthorized': '页面未授权，请重新加载 DSH。',
      'errors.forbidden': 'Host 拒绝了此请求。',
      'errors.not-found': '未找到插件路由，Host 部分是否已加载？',
      'errors.internal-error': 'Host 内部出错。',
      'errors.unknown': '出现未知错误。',
    }

    /**
     * Localize a stable Host error code. Unknown codes never surface raw
     * Host text; they collapse to a generic message.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {unknown} code - error code from the Host or the fetch layer.
     * @returns {string} localized message.
     */
    function errorText(t, code) {
      const normalized = typeof code === 'string' && KNOWN_ERROR_SET.has(code) ? code : 'unknown'
      return t('errors.' + normalized)
    }

    /**
     * Normalize any incoming code to a known code, preserving the existing
     * fallback when the code is unrecognized.
     * @param {unknown} code - candidate code.
     * @returns {string} known code.
     */
    function normalizeErrorCode(code) {
      return typeof code === 'string' && KNOWN_ERROR_SET.has(code) ? code : 'internal-error'
    }

    // ==================================================================
    // Section 3 — Theme-token stylesheet (one static string, prefix dsh-og-)
    //
    // Only --dsw-alias-* tokens are used for colour, background and border.
    // The single literal is the dialog drop shadow, which is chrome rather
    // than colour and keeps the modal legible on every theme.
    // ==================================================================

    const CSS = `
/* ---------- sidebar card surface ---------- */
.dsh-og-host { display: block; flex: 1 1 auto; width: 100%; min-width: 0; font: inherit; color: var(--dsw-alias-label-primary); }
.dsh-og-host * { box-sizing: border-box; }
.dsh-og-host--rail { display: flex; flex: none; align-items: center; justify-content: center; width: auto; }
.dsh-og-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

.dsh-og-card {
  display: flex; flex-direction: column; gap: 3px;
  width: 100%; height: 104px; max-height: 110px; min-width: 0;
  margin: 0; padding: 7px 9px; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; text-align: left; cursor: pointer; overflow: hidden;
}
.dsh-og-card:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-og-card:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.dsh-og-card--stale { opacity: 0.62; }

.dsh-og-card-head { display: flex; align-items: center; gap: 5px; min-width: 0; height: 18px; }
.dsh-og-card-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; line-height: 18px; }
.dsh-og-card-chip { flex: none; font-size: 9px; line-height: 14px; letter-spacing: 0.04em; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 3px; color: var(--dsw-alias-label-secondary); }
.dsh-og-ring { flex: none; display: block; }
.dsh-og-chevron { flex: none; display: block; color: var(--dsw-alias-label-tertiary); }

.dsh-og-card-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.dsh-og-meter-row { display: grid; grid-template-columns: 34px minmax(0, 1fr) 34px; align-items: center; gap: 5px; min-width: 0; height: 14px; }
.dsh-og-meter-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; line-height: 14px; color: var(--dsw-alias-label-secondary); }
.dsh-og-meter-percent { text-align: right; font-size: 11px; line-height: 14px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dsh-og-meter-percent--warn { color: var(--dsw-alias-state-warn-label); font-weight: 600; }
.dsh-og-meter-percent--error { color: var(--dsw-alias-label-primary); font-weight: 700; }
.dsh-og-meter-percent--muted { color: var(--dsw-alias-label-tertiary); }

.dsh-og-meter-track { position: relative; display: block; min-width: 0; width: 100%; height: 3px; border-radius: 2px; background: var(--dsw-alias-border-l1); overflow: hidden; }
.dsh-og-meter-track--lg { height: 6px; border-radius: 3px; }
.dsh-og-meter-fill { display: block; height: 100%; width: 0; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 180ms ease; }
.dsh-og-meter-fill--warn { background: var(--dsw-alias-state-warn-primary); }
.dsh-og-meter-fill--error { background: var(--dsw-alias-state-error-primary); }
.dsh-og-meter-fill--muted { background: var(--dsw-alias-label-tertiary); }

.dsh-og-card-foot { display: flex; align-items: center; gap: 4px; min-width: 0; height: 13px; }
.dsh-og-card-foot-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; line-height: 13px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-og-dot { flex: none; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); }
.dsh-og-dot--error { background: var(--dsw-alias-state-error-primary); }
.dsh-og-dot--warn { background: var(--dsw-alias-state-warn-label); }
.dsh-og-dot--success { background: var(--dsw-alias-state-success-primary); }

.dsh-og-skeleton-wrap { display: flex; flex-direction: column; gap: 5px; padding: 2px 0; }
.dsh-og-skeleton { display: block; height: 6px; border-radius: 3px; background: var(--dsw-alias-bg-skeleton); }
.dsh-og-skeleton--short { width: 55%; }
@media (prefers-reduced-motion: no-preference) {
  .dsh-og-skeleton { animation: dsh-og-pulse 1.4s ease-in-out infinite; }
}
@keyframes dsh-og-pulse { 0%, 100% { opacity: 0.55; } 50% { opacity: 0.95; } }

.dsh-og-connect { display: flex; flex-direction: column; gap: 3px; min-width: 0; padding: 2px 0; }
.dsh-og-connect-text { font-size: 11px; line-height: 14px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-og-connect-cta { align-self: flex-start; font-size: 11px; line-height: 16px; font-weight: 600; color: var(--dsw-alias-brand-primary); }
.dsh-og-connect-cta::after { content: ' →'; }

/* ---------- 56px rail ---------- */
.dsh-og-rail-btn {
  position: relative; display: flex; align-items: center; justify-content: center;
  width: 36px; height: 36px; margin: 0; padding: 0; border: 1px solid transparent; border-radius: 12px;
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer;
}
.dsh-og-rail-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-og-rail-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.dsh-og-rail-ring { position: relative; display: block; width: 36px; height: 36px; }
.dsh-og-rail-inner { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 10px; line-height: 10px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dsh-og-rail-dot { position: absolute; top: 2px; right: 2px; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-error-primary); box-shadow: 0 0 0 2px var(--dsw-alias-bg-base); }
.dsh-og-keyglyph { display: block; color: var(--dsw-alias-label-secondary); }

/* ---------- overlay + dialog shell ---------- */
.dsh-og-overlay {
  position: absolute; inset: 0; z-index: 1; display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px; box-sizing: border-box;
  background: var(--dsw-alias-bg-mask-1); pointer-events: auto;
}
.dsh-og-dialog {
  display: flex; flex-direction: column;
  width: min(760px, 100%); max-height: calc(100% - 48px); min-width: 0; box-sizing: border-box;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-panel, 16px); overflow: hidden;
  box-shadow: 0 18px 48px var(--dsw-alias-bg-mask-3);
  font: inherit; font-size: 13px; outline: none;
}
.dsh-og-dialog * { box-sizing: border-box; }

.dsh-og-dialog-header {
  flex: none; display: flex; align-items: flex-start; gap: 10px;
  padding: 14px 18px; background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dsh-og-dialog-titlewrap { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dsh-og-dialog-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-og-dialog-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 21px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-og-dialog-meta { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-og-dialog-actions { flex: none; display: flex; align-items: center; gap: 6px; }
.dsh-og-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; margin: 0; padding: 0;
  border: 1px solid transparent; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer;
}
.dsh-og-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-og-icon-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }

.dsh-og-chip { flex: none; font-size: 9px; line-height: 14px; letter-spacing: 0.04em; padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 3px; color: var(--dsw-alias-label-secondary); }

.dsh-og-dialog-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; padding: 0 18px; }
.dsh-og-dialog-footer {
  flex: none; padding: 12px 18px; background: var(--dsw-alias-bg-layer-2);
  border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary);
}

/* ---------- notices, sections, generic rows ---------- */
.dsh-og-notice { display: flex; align-items: flex-start; gap: 6px; min-height: 20px; padding: 5px 0 0; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dsh-og-notice--success { color: var(--dsw-alias-state-success-primary); }
.dsh-og-notice--warn { color: var(--dsw-alias-state-warn-label); }
.dsh-og-notice--error { color: var(--dsw-alias-state-error-primary); }

.dsh-og-section { padding: 14px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-og-section:last-child { border-bottom: none; }
.dsh-og-section-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 28px; margin-bottom: 6px; }
.dsh-og-section-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 18px; }
.dsh-og-section-sub { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-og-section-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-og-grow { flex: 1 1 auto; min-width: 0; }

.dsh-og-label { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-primary); }
.dsh-og-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.dsh-og-notes { display: grid; gap: 3px; margin: 8px 0 0; padding-left: 16px; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); }
.dsh-og-error-text { font-size: 11px; line-height: 15px; color: var(--dsw-alias-state-error-primary); }

.dsh-og-banner { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; margin: 10px 0 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 16px; }
.dsh-og-banner--error { border-color: var(--dsw-alias-state-error-primary); }
.dsh-og-banner--warn { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-og-banner--success { border-color: var(--dsw-alias-state-success-primary); }

/* ---------- controls ---------- */
.dsh-og-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 28px; margin: 0; padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 26px;
  white-space: nowrap; cursor: pointer;
}
.dsh-og-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-og-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-og-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dsh-og-btn--primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); }
.dsh-og-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dsh-og-btn--danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.dsh-og-btn--small { height: 24px; padding: 0 8px; font-size: 11px; line-height: 22px; }

.dsh-og-input, .dsh-og-select {
  height: 28px; min-width: 0; margin: 0; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px;
}
.dsh-og-input::placeholder { color: var(--dsw-alias-label-tertiary); opacity: 1; }
.dsh-og-input:focus-visible, .dsh-og-select:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-og-input--search { width: 100%; }
.dsh-og-input--number { width: 96px; }
.dsh-og-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-og-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.dsh-og-row--between { justify-content: space-between; }
.dsh-og-row--start { align-items: flex-start; }
.dsh-og-searchrow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; margin: 6px 0; }
.dsh-og-searchrow .dsh-og-input--search { flex: 1 1 180px; width: auto; }
.dsh-og-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 16px; }

.dsh-og-seg { display: inline-flex; align-items: center; gap: 2px; padding: 2px; background: var(--dsw-alias-bg-module-platform); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; }
.dsh-og-seg-btn { height: 24px; margin: 0; padding: 0 10px; border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; cursor: pointer; }
.dsh-og-seg-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-og-seg-btn--active { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.dsh-og-seg-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.dsh-og-seg-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }

/* ---------- usage meters ---------- */
.dsh-og-meters { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 8px; }
.dsh-og-meter-card { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px 12px; background: var(--dsw-alias-settings-card-fill); border: 1px solid var(--dsw-alias-settings-card-stroke); border-radius: 10px; }
.dsh-og-meter-card-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
.dsh-og-meter-card-value { font-size: 20px; line-height: 26px; font-weight: 600; font-variant-numeric: tabular-nums; }
.dsh-og-meter-card-reset { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-og-meter-card-status { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); }

/* ---------- tables ---------- */
.dsh-og-table-wrap { width: 100%; max-width: 100%; overflow-x: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; }
.dsh-og-table { width: 100%; border-collapse: collapse; font-size: 12px; line-height: 16px; }
.dsh-og-table th, .dsh-og-table td { padding: 6px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--dsw-alias-border-l1); white-space: nowrap; }
.dsh-og-table thead th { font-size: 11px; font-weight: 500; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); }
.dsh-og-table tbody tr:last-child td { border-bottom: none; }
.dsh-og-table tfoot td { font-weight: 600; background: var(--dsw-alias-bg-module-platform); border-top: 1px solid var(--dsw-alias-border-l2); border-bottom: none; }
.dsh-og-align-right { text-align: right !important; }
.dsh-og-th-btn { display: inline-flex; align-items: center; gap: 3px; margin: 0; padding: 0; border: none; background: transparent; color: inherit; font: inherit; font-weight: 500; cursor: pointer; }
.dsh-og-th-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-og-sort-ind { font-size: 9px; color: var(--dsw-alias-label-tertiary); }
.dsh-og-cell-model { min-width: 150px; }
.dsh-og-cell-strong { display: block; color: var(--dsw-alias-label-primary); }
.dsh-og-cell-sub { display: block; font-size: 10px; line-height: 13px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-og-table-note { margin: 5px 0 0; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.dsh-og-num { font-variant-numeric: tabular-nums; }
.dsh-og-empty { padding: 14px 8px; text-align: center; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }

/* ---------- badges, kv, manual setup ---------- */
.dsh-og-badge { display: inline-block; font-size: 10px; line-height: 14px; padding: 0 5px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 4px; color: var(--dsw-alias-label-secondary); }
.dsh-og-badge--free { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.dsh-og-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; word-break: break-all; }
.dsh-og-link { color: var(--dsw-alias-link); text-decoration: underline; word-break: break-all; }
.dsh-og-kv { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 4px 10px; align-items: baseline; margin: 8px 0; font-size: 12px; line-height: 17px; }
.dsh-og-kv-label { color: var(--dsw-alias-label-tertiary); }
.dsh-og-kv-value { color: var(--dsw-alias-label-primary); min-width: 0; }
.dsh-og-manual { margin-top: 12px; padding: 12px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 10px; }
.dsh-og-manual-title { font-size: 12px; font-weight: 600; line-height: 17px; }

/* ---------- setup + key form ---------- */
.dsh-og-setup { display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-settings-card-fill); }
.dsh-og-setup-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 20px; }
.dsh-og-setup-body { margin: 0; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-og-keyrow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.dsh-og-keyrow .dsh-og-input { flex: 1 1 220px; width: auto; }
.dsh-og-key-actions { display: flex; align-items: center; gap: 6px; }

/* ---------- confirm bar ---------- */
.dsh-og-confirm { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 16px; }
.dsh-og-confirm-text { flex: 1 1 auto; min-width: 0; color: var(--dsw-alias-label-primary); }

/* ---------- responsive ---------- */
@media (max-width: 767px) {
  .dsh-og-overlay { padding: 0; }
  .dsh-og-dialog { width: 100%; height: 100%; max-height: none; border-radius: 0; border-left: none; border-right: none; }
  .dsh-og-meters { grid-template-columns: 1fr; }
  .dsh-og-two-col { grid-template-columns: 1fr; }
  .dsh-og-kv { grid-template-columns: 110px minmax(0, 1fr); }
  .dsh-og-dialog-header { padding: 10px 12px; }
  .dsh-og-dialog-body { padding: 0 12px; }
  .dsh-og-dialog-footer { padding: 8px 12px; }
}

/* iOS Safari zooms below 16px on focus; keep text inputs at the safe floor. */
@media (pointer: coarse) {
  .dsh-og-input, .dsh-og-select { font-size: 16px; }
}

/* ---------- reduced motion ---------- */
@media (prefers-reduced-motion: reduce) {
  .dsh-og-meter-fill { transition: none; }
  .dsh-og-skeleton { animation: none; }
  .dsh-og-card, .dsh-og-rail-btn, .dsh-og-btn, .dsh-og-seg-btn { transition: none; }
}
`

    // ==================================================================
    // Section 4 — Formatting and defensive data derivation
    // ==================================================================

    /**
     * Keep only plain objects; every Host payload read goes through this.
     * @param {unknown} value - candidate.
     * @returns {object|null} plain object or null.
     */
    function safeObject(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null
    }

    /**
     * @param {unknown} value - candidate.
     * @returns {number|null} finite number or null.
     */
    function finiteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }

    /**
     * @param {unknown} value - candidate.
     * @returns {number|null} finite percent or null (never coerced or faked).
     */
    function toPercent(value) {
      return finiteNumber(value)
    }

    /**
     * Compact token/request count: 1234 -> 1.2K. Language-neutral units; the
     * value itself stays exact below 1000.
     * @param {unknown} value - candidate number.
     * @returns {string} display text.
     */
    function formatCount(value) {
      const number = finiteNumber(value)
      if (number === null) return '—'
      const absolute = Math.abs(number)
      const trim = (text) => text.endsWith('.0') ? text.slice(0, -2) : text
      if (absolute >= 1_000_000_000) return trim((number / 1_000_000_000).toFixed(absolute >= 10_000_000_000 ? 0 : 1)) + 'B'
      if (absolute >= 1_000_000) return trim((number / 1_000_000).toFixed(absolute >= 10_000_000 ? 0 : 1)) + 'M'
      if (absolute >= 1_000) return trim((number / 1_000).toFixed(absolute >= 10_000 ? 0 : 1)) + 'K'
      return String(Math.round(number))
    }

    /**
     * @param {unknown} value - candidate USD amount.
     * @returns {string} '$1.23' or the em dash.
     */
    function formatUsd(value) {
      const number = finiteNumber(value)
      return number === null ? '—' : '$' + number.toFixed(2)
    }

    /**
     * Estimated local allowance: keeps tiny non-zero amounts visible.
     * @param {unknown} value - candidate USD amount.
     * @returns {string} display text.
     */
    function formatUsdEstimate(value) {
      const number = finiteNumber(value)
      if (number === null) return '—'
      if (number <= 0) return '$0.00'
      if (number < 0.01) return '<$0.01'
      return '$' + number.toFixed(2)
    }

    /**
     * @param {unknown} value - per-million-token price.
     * @returns {string|null} display text or null.
     */
    function formatPrice(value) {
      const number = finiteNumber(value)
      if (number === null) return null
      return '$' + String(Math.round(number * 100) / 100)
    }

    /** Lazily-created date formatter for local reset times. */
    let dateTimeFormatter

    /**
     * Format an ISO instant in the reader's local time.
     * @param {unknown} value - ISO timestamp.
     * @returns {string|null} local date/time text or null when unusable.
     */
    function formatDateTime(value) {
      if (typeof value !== 'string' || value === '') return null
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return null
      try {
        if (dateTimeFormatter === undefined) {
          dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
          })
        }
        return dateTimeFormatter.format(date)
      } catch (error) {
        return date.toISOString().slice(5, 16).replace('T', ' ')
      }
    }

    /**
     * Localized relative age ('just now', '12s ago', …).
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {number} milliseconds - elapsed time.
     * @returns {string} age text.
     */
    function formatAgo(t, milliseconds) {
      const totalSeconds = Math.max(0, Math.round(milliseconds / 1000))
      if (totalSeconds < 5) return t('time.now')
      if (totalSeconds < 60) return t('time.seconds', { n: totalSeconds })
      const minutes = Math.floor(totalSeconds / 60)
      if (minutes < 60) return t('time.minutes', { n: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('time.hours', { n: hours })
      return t('time.days', { n: Math.floor(hours / 24) })
    }

    /**
     * @param {object|null} status - status payload (may be null).
     * @returns {string} one of PLANS.
     */
    function planOf(status) {
      const plan = status && typeof status.plan === 'string' ? status.plan : ''
      return PLANS.indexOf(plan) === -1 ? 'go' : plan
    }

    /**
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {string} plan - normalized plan id.
     * @returns {string} localized plan name.
     */
    function planLabel(t, plan) {
      return t('plan.' + (PLANS.indexOf(plan) === -1 ? 'go' : plan))
    }

    /**
     * @param {unknown} plan - plan id.
     * @returns {string} short chip text.
     */
    function planChip(plan) {
      return PLAN_CHIPS[plan] || PLAN_CHIPS.go
    }

    /**
     * @param {object|null} status - status payload.
     * @param {string} key - meter key.
     * @returns {object|null} one usage meter.
     */
    function usageMeter(status, key) {
      const usage = status ? safeObject(status.usage) : null
      return usage ? safeObject(usage[key]) : null
    }

    /**
     * Threshold tone for one meter: error at 100% or rate limiting, warning
     * from 80%, muted when the Host has no number yet.
     * @param {object|null} usage - one usage meter.
     * @returns {'ok'|'warn'|'error'|'muted'} tone.
     */
    function toneForUsage(usage) {
      if (!usage) return 'muted'
      if (usage.status === 'rate-limited') return 'error'
      const percent = toPercent(usage.percent)
      if (percent === null) return 'muted'
      if (percent >= 100) return 'error'
      if (percent >= 80) return 'warn'
      return 'ok'
    }

    /**
     * Highest meter percent and the worst tone, for the ring gauges.
     * @param {object|null} status - status payload.
     * @returns {{ percent: number|null, tone: 'ok'|'warn'|'error'|'muted' }} gauge state.
     */
    function meterSummary(status) {
      let percent = null
      let tone = 'muted'
      if (!status || status.configured !== true) return { percent, tone }
      for (const key of METER_KEYS) {
        const usage = usageMeter(status, key)
        const value = toPercent(usage && usage.percent)
        const usageTone = toneForUsage(usage)
        if (value !== null && (percent === null || value > percent)) percent = value
        if (usageTone === 'error') tone = 'error'
        else if (usageTone === 'warn' && tone !== 'error') tone = 'warn'
        else if (usageTone === 'ok' && tone === 'muted') tone = 'ok'
      }
      return { percent, tone }
    }

    /**
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {number|null} percent - percent or null.
     * @returns {string} display percent.
     */
    function formatPercent(t, percent) {
      return percent === null ? t('meter.unknownPercent') : String(Math.round(percent)) + '%'
    }

    /**
     * Localized status word for one meter.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object|null} usage - one usage meter.
     * @returns {string} status label.
     */
    function usageStatusLabel(t, usage) {
      if (!usage) return t('meter.statusUnknown')
      if (usage.status === 'rate-limited') return t('meter.statusRateLimited')
      if (usage.status === 'ok') return t('meter.statusOk')
      return t('meter.statusUnknown')
    }

    /**
     * @param {unknown} value - failure-shaped value.
     * @returns {string|null} stable code.
     */
    function errorCodeOf(value) {
      const box = safeObject(value)
      return box && typeof box.code === 'string' ? box.code : null
    }

    /**
     * Resolve the failure to display: a client fetch error wins over the
     * cached Host failure report.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object|null} status - status payload.
     * @param {object|null} statusError - client-side last error.
     * @returns {{ code: string, text: string, retryAfterMs: number|null }|null} failure.
     */
    function resolveFailure(t, status, statusError) {
      const reported = status ? safeObject(status.failure) : null
      const reportedCode = errorCodeOf(reported)
      const clientCode = errorCodeOf(statusError)
      const code = clientCode || reportedCode
      if (code === null) return null
      return { code, text: errorText(t, code), retryAfterMs: reported ? finiteNumber(reported.retryAfterMs) : null }
    }

    /**
     * The freshest status available: the detail snapshot and the status poll
     * both carry one; prefer whichever arrived most recently so an open dialog
     * still reflects the 15s status poll.
     * @param {object} state - store snapshot.
     * @returns {object|null} status payload.
     */
    function pickStatus(state) {
      const detail = state.detail
      const detailStatus = detail ? safeObject(detail.status) : null
      const detailAt = finiteNumber(state.detailReceivedAt)
      const statusAt = finiteNumber(state.statusReceivedAt)
      if (state.status !== null && statusAt !== null && (detailAt === null || statusAt > detailAt)) {
        return state.status
      }
      return detailStatus || state.status
    }

    /**
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object} state - store snapshot.
     * @param {number} now - local clock sample.
     * @returns {string} last-update text.
     */
    function updatedAgoText(t, state, now) {
      // The official snapshot timestamp is the honest freshness signal: the
      // 15s status poll only re-reads the Host cache and keeps working after
      // automatic polling has stopped. Fall back to the local receipt time
      // only when the Host reports no official fetch yet.
      const status = pickStatus(state)
      const fetchedAt = finiteNumber(status && status.usageFetchedAt)
      const receivedAt = finiteNumber(state.statusReceivedAt)
      const at = fetchedAt !== null && fetchedAt > 0 ? fetchedAt : receivedAt
      if (at === null || at <= 0) return t('detail.updatedUnknown')
      return t('detail.updated', { age: formatAgo(t, Math.max(0, now - at)) })
    }

    /**
     * Localize a store notice (success message key or error code + hint).
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object|null} notice - store notice.
     * @returns {string} display text.
     */
    function noticeText(t, notice) {
      const box = safeObject(notice)
      if (!box) return ''
      if (typeof box.key === 'string') return t(box.key)
      const code = typeof box.code === 'string' ? box.code : 'internal-error'
      const base = errorText(t, code)
      return typeof box.suffixKey === 'string' ? base + ' ' + t(box.suffixKey) : base
    }

    /**
     * One meter phrase for the rail tooltip/accessible name.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object|null} status - status payload.
     * @param {string} key - meter key.
     * @returns {string} phrase including percent and local reset time.
     */
    function meterPhrase(t, status, key) {
      const usage = usageMeter(status, key)
      const label = t('meter.' + key)
      const percent = toPercent(usage && usage.percent)
      const reset = formatDateTime(usage && usage.resetsAt)
      if (percent === null) {
        const state = usage && usage.status === 'rate-limited'
          ? t('meter.statusRateLimited')
          : t('common.unavailable')
        return label + ' ' + state
      }
      const value = label + ' ' + Math.round(percent) + '%'
      return reset === null ? value : value + ', ' + t('common.resetsAt', { time: reset })
    }

    /**
     * Rail button tooltip/accessible name: all three meters and reset times.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {object} state - store snapshot.
     * @returns {string} accessible summary.
     */
    function railSummary(t, state) {
      const status = state.status
      if (!status) return t('rail.loading')
      if (status.configured !== true) return t('rail.unconfigured')
      const meters = METER_KEYS.map(key => meterPhrase(t, status, key)).join(' · ')
      const base = t('rail.summary', { meters })
      const failure = resolveFailure(t, status, state.statusError)
      return failure === null ? base : base + ' — ' + failure.text
    }

    /**
     * Host interval milliseconds -> whole seconds for the settings form.
     * @param {unknown} milliseconds - configured interval.
     * @returns {number} seconds.
     */
    function intervalSeconds(milliseconds) {
      const value = finiteNumber(milliseconds)
      return value === null ? DEFAULT_INTERVAL_SEC : Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(value / 1000)))
    }

    /**
     * Localized input-modality label.
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {unknown} value - modality token.
     * @returns {string} label.
     */
    function modalityLabel(t, value) {
      switch (value) {
        case 'text': return t('modality.text')
        case 'image': return t('modality.image')
        case 'audio': return t('modality.audio')
        case 'video': return t('modality.video')
        default: return t('modality.unknown')
      }
    }

    /**
     * HTTP status fallback when an error body carries no code.
     * @param {number} status - HTTP status.
     * @returns {string} stable code.
     */
    function httpFallbackCode(status) {
      if (status === 400) return 'bad-request'
      if (status === 401) return 'unauthorized'
      if (status === 403) return 'forbidden'
      if (status === 404) return 'not-found'
      if (status === 405) return 'method-not-allowed'
      if (status === 413) return 'payload-too-large'
      if (status === 415) return 'unsupported-media-type'
      if (status >= 500) return 'internal-error'
      return 'internal-error'
    }

    // ==================================================================
    // Section 5 — Module-level store, Host actions, polling loop
    // ==================================================================

    /** Immutable initial store snapshot. */
    const INITIAL_STATE = Object.freeze({
      status: null,
      statusBusy: false,
      statusError: null,
      statusReceivedAt: 0,
      detail: null,
      detailBusy: false,
      detailError: null,
      detailReceivedAt: 0,
      open: false,
      notice: null,
      actionBusy: null,
      exportBusy: false,
      capability: Object.freeze({ settingsUnavailable: false, providerUnavailable: false }),
    })

    let storeState = INITIAL_STATE
    const storeListeners = new Set()

    /**
     * @returns {object} current immutable snapshot.
     */
    function getStoreSnapshot() {
      return storeState
    }

    /**
     * @param {() => void} listener - change callback.
     * @returns {() => void} unsubscribe.
     */
    function subscribeStore(listener) {
      storeListeners.add(listener)
      return () => { storeListeners.delete(listener) }
    }

    /**
     * Merge one immutable patch and notify subscribers only when something
     * actually changed (reference comparison per key).
     * @param {object} patch - partial store state.
     */
    function setStoreState(patch) {
      let changed = false
      for (const key of Object.keys(patch)) {
        if (patch[key] !== storeState[key]) { changed = true; break }
      }
      if (!changed) return
      storeState = Object.assign({}, storeState, patch)
      for (const listener of Array.from(storeListeners)) {
        try {
          listener()
        } catch (error) {
          console.error('dsh-opencode-go: store listener failed', error)
        }
      }
    }

    /** The store face handed to `useSyncExternalStore`. */
    const store = Object.freeze({ getSnapshot: getStoreSnapshot, subscribe: subscribeStore })

    /** Every live AbortController; aborting all is the unload cleanup. */
    const activeRequests = new Set()
    let statusController = null
    let detailController = null
    /** Monotonic request clock: older responses never overwrite newer state. */
    let fetchClock = 0
    let statusAppliedClock = 0
    let detailAppliedClock = 0

    /** Abort every in-flight request (unload, or superseded channel). */
    function abortAllRequests() {
      if (statusController !== null) {
        statusController.abort()
        statusController = null
      }
      if (detailController !== null) {
        detailController.abort()
        detailController = null
      }
      for (const controller of Array.from(activeRequests)) controller.abort()
      activeRequests.clear()
    }

    /**
     * One JSON round-trip to a same-origin plugin route. Never throws: a
     * network failure, timeout or abort resolves to a stable result object.
     * @param {string} path - relative plugin route.
     * @param {{ method?: string, body?: object, controller?: AbortController }} [options] - request options.
     * @returns {Promise<{ ok: boolean, data?: object, code?: string, aborted?: boolean, status?: number }>} result.
     */
    async function requestJson(path, options) {
      const settings = options || {}
      const controller = settings.controller || new AbortController()
      activeRequests.add(controller)
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)
      try {
        const method = settings.method === 'POST' ? 'POST' : 'GET'
        const headers = { accept: 'application/json' }
        const init = { method, headers, cache: 'no-store', credentials: 'same-origin', signal: controller.signal }
        if (settings.body !== undefined) {
          headers['content-type'] = 'application/json'
          init.body = JSON.stringify(settings.body)
        }
        const response = await fetch(path, init)
        let payload = null
        try {
          payload = await response.json()
        } catch (error) {
          payload = null
        }
        const body = safeObject(payload)
        if (!response.ok) {
          const code = body && typeof body.code === 'string' ? body.code : httpFallbackCode(response.status)
          return { ok: false, code: normalizeErrorCode(code), status: response.status }
        }
        // A 2xx HTML/empty response (proxy, login page, SPA fallback) is not a
        // plugin answer; never paint a false "configured" state from it.
        if (body === null) return { ok: false, code: 'invalid-response', status: response.status }
        if (body.ok === false) {
          const code = typeof body.code === 'string' ? body.code : 'internal-error'
          return { ok: false, code: normalizeErrorCode(code), status: response.status }
        }
        return { ok: true, data: body || {}, status: response.status }
      } catch (error) {
        if (timedOut) return { ok: false, code: 'timeout' }
        if (controller.signal.aborted) return { ok: false, code: 'aborted', aborted: true }
        return { ok: false, code: 'network-error' }
      } finally {
        clearTimeout(timeout)
        activeRequests.delete(controller)
      }
    }

    /**
     * @param {string} path - relative plugin route.
     * @param {object} body - JSON object body.
     * @returns {Promise<object>} request result.
     */
    function postRoute(path, body) {
      return requestJson(path, { method: 'POST', body })
    }

    /**
     * Refresh the status snapshot. A newer call aborts the older one; a
     * response that arrives behind a newer applied response is dropped.
     * @returns {Promise<object>} request result.
     */
    function refreshStatus() {
      const controller = new AbortController()
      activeRequests.add(controller)
      if (statusController !== null) statusController.abort()
      statusController = controller
      setStoreState({ statusBusy: true })
      const startedAt = ++fetchClock
      return requestJson(ROUTES.status, { controller }).then(result => {
        if (statusController === controller) statusController = null
        if (result.aborted) {
          // Only the latest request may clear the busy flag; a newer request
          // already owns it when statusController is non-null.
          if (statusController === null) setStoreState({ statusBusy: false })
          return result
        }
        if (!result.ok) {
          setStoreState({ statusBusy: false, statusError: { code: result.code } })
          return result
        }
        if (startedAt < statusAppliedClock) {
          setStoreState({ statusBusy: false })
          return result
        }
        statusAppliedClock = startedAt
        setStoreState({
          status: result.data,
          statusReceivedAt: Date.now(),
          statusBusy: false,
          statusError: null,
        })
        return result
      })
    }

    /**
     * Refresh the detail snapshot (status + models + ledger + export). The
     * embedded status is merged into the status channel only when it is newer.
     * @returns {Promise<object>} request result.
     */
    function refreshDetail() {
      const controller = new AbortController()
      activeRequests.add(controller)
      if (detailController !== null) detailController.abort()
      detailController = controller
      setStoreState({ detailBusy: true })
      const startedAt = ++fetchClock
      return requestJson(ROUTES.detail, { controller }).then(result => {
        if (detailController === controller) detailController = null
        if (result.aborted) {
          if (detailController === null) setStoreState({ detailBusy: false })
          return result
        }
        if (!result.ok) {
          setStoreState({ detailBusy: false, detailError: { code: result.code } })
          return result
        }
        if (startedAt < detailAppliedClock) {
          setStoreState({ detailBusy: false })
          return result
        }
        detailAppliedClock = startedAt
        const data = result.data
        const embeddedStatus = data ? safeObject(data.status) : null
        // The Host is the authority on the export snapshot: an explicit null
        // means it was cleared (key removed) or the Host restarted. Never
        // resurrect a previous workspace-wide export in the browser.
        const detail = data
        const patch = { detail, detailReceivedAt: Date.now(), detailBusy: false, detailError: null }
        if (embeddedStatus !== null && startedAt > statusAppliedClock) {
          statusAppliedClock = startedAt
          patch.status = embeddedStatus
          patch.statusReceivedAt = Date.now()
          patch.statusError = null
        }
        setStoreState(patch)
        return result
      })
    }

    /**
     * Run one user action, publishing its busy state and localized notice.
     * @param {string} actionId - id used for busy rendering.
     * @param {string} successKey - dictionary key for the success notice.
     * @param {() => Promise<object>} run - action body.
     * @returns {Promise<object>} action result.
     */
    function performAction(actionId, successKey, run) {
      setStoreState({ actionBusy: actionId, notice: null })
      return Promise.resolve()
        .then(run)
        .catch(() => ({ ok: false, code: 'internal-error' }))
        .then(result => {
          if (result && result.ok === true) {
            setStoreState({ actionBusy: null, notice: { tone: 'success', key: successKey } })
          } else if (result && result.aborted === true) {
            setStoreState({ actionBusy: null })
          } else {
            const code = result && typeof result.code === 'string' ? result.code : 'internal-error'
            const suffixKey = result && typeof result.suffixKey === 'string' ? result.suffixKey : undefined
            setStoreState({ actionBusy: null, notice: { tone: 'error', code, suffixKey } })
            noteCapabilityFailure(code)
          }
          return result
        })
    }

    /**
     * Remember that this Host cannot provide a management API, so the dialog
     * offers manual setup values.
     * @param {string} code - failure code.
     */
    function noteCapabilityFailure(code) {
      if (code === 'settings-unavailable' || code === 'credentials-unavailable') {
        setStoreState({ capability: Object.assign({}, storeState.capability, { settingsUnavailable: true }) })
      } else if (code === 'provider-unwritable' || code === 'provider-conflict' || code === 'provider-missing') {
        setStoreState({ capability: Object.assign({}, storeState.capability, { providerUnavailable: true }) })
      }
    }

    /** Open the dialog, fetching the detail snapshot when it opens. */
    function openDetail() {
      setStoreState({ open: true, notice: null })
      if (storeState.status === null) void refreshStatus()
      // DetailOverlay fetches its own detail snapshot when it opens; issuing
      // one here as well only aborts the first request.
    }

    /** Close the dialog and cancel its detail request. */
    function closeDetail() {
      if (detailController !== null) {
        detailController.abort()
        detailController = null
      }
      setStoreState({ open: false, notice: null })
    }

    /** Clear the aria-live notice region. */
    function clearNotice() {
      setStoreState({ notice: null })
    }

    /**
     * Save a new API key. The caller clears its input before awaiting; the
     * secret is never stored in React state after submission.
     * @param {string} key - API key.
     * @returns {Promise<object>} action result.
     */
    function saveKey(key) {
      return performAction('key', 'notice.keySaved', async () => {
        const result = await postRoute(ROUTES.key, { key })
        if (result.ok) {
          void refreshStatus()
          void refreshDetail()
          const warnings = result.data && Array.isArray(result.data.warnings)
            ? result.data.warnings.filter(code => typeof code === 'string')
            : []
          if (warnings.length > 0) return { ...result, warnings }
        }
        return result
      }).then(result => {
        if (result && result.ok === true && Array.isArray(result.warnings) && result.warnings.length > 0) {
          // The key is stored but could not be verified or the provider could
          // not be created; keep the success and surface the warnings.
          setStoreState({ notice: { tone: 'warn', key: 'notice.keySavedWarnings' } })
        }
        return result
      })
    }

    /**
     * Remove the stored key.
     * @returns {Promise<object>} action result.
     */
    function clearKey() {
      return performAction('keyClear', 'notice.keyRemoved', async () => {
        const result = await postRoute(ROUTES.key, { clear: true })
        if (result.ok) {
          void refreshStatus()
          void refreshDetail()
        }
        return result
      })
    }

    /**
     * Persist plan and polling intervals.
     * @param {string} plan - plan id.
     * @param {number} activeSeconds - active interval seconds.
     * @param {number} idleSeconds - idle interval seconds.
     * @returns {Promise<object>} action result.
     */
    function saveSettings(plan, activeSeconds, idleSeconds) {
      return performAction('settings', 'notice.settingsSaved', async () => {
        const result = await postRoute(ROUTES.settings, {
          plan,
          activeMs: activeSeconds * 1000,
          idleMs: idleSeconds * 1000,
        })
        if (result.ok) {
          void refreshStatus()
          // Model limits are materialized in the detail snapshot for the
          // selected plan; refresh it so the table does not show stale Go
          // values under a Go Plus label for up to 30 seconds.
          void refreshDetail()
        }
        return result
      })
    }

    /**
     * Ask the Host to re-fetch official usage now, then refresh snapshots.
     * @returns {Promise<object>} action result.
     */
    function refreshUsage() {
      return performAction('usage', 'notice.usageRefreshed', async () => {
        const result = await postRoute(ROUTES.refresh, { target: 'usage' })
        void refreshStatus()
        void refreshDetail()
        return result
      })
    }

    /**
     * Ask the Host to re-fetch the official model catalog (no provider write).
     * @returns {Promise<object>} action result.
     */
    function refreshCatalog() {
      return performAction('catalog', 'notice.catalogRefreshed', async () => {
        const result = await postRoute(ROUTES.refresh, { target: 'catalog' })
        void refreshStatus()
        void refreshDetail()
        return result
      })
    }

    /**
     * Fetch the official catalog and apply it to the provider model list.
     * The UI confirms this before calling.
     * @returns {Promise<object>} action result.
     */
    function applyProviderModels() {
      return performAction('providerModels', 'notice.providerModelsRefreshed', async () => {
        const result = await postRoute(ROUTES.refresh, { target: 'catalog', apply: true })
        if (result.ok) {
          void refreshStatus()
          void refreshDetail()
        }
        return result
      })
    }

    /**
     * Ensure the llm-pi-ai provider entry exists.
     * @returns {Promise<object>} action result.
     */
    function ensureProvider() {
      return performAction('providerEnsure', 'notice.providerEnsured', async () => {
        const result = await postRoute(ROUTES.provider, { action: 'ensure' })
        if (result.ok) void refreshStatus()
        return result
      })
    }

    /**
     * Remove the provider entry (the stored key is kept).
     * @returns {Promise<object>} action result.
     */
    function removeProvider() {
      return performAction('providerRemove', 'notice.providerRemoved', async () => {
        const result = await postRoute(ROUTES.provider, { action: 'remove' })
        if (result.ok) {
          void refreshStatus()
          void refreshDetail()
        }
        return result
      })
    }

    /**
     * Clear the local per-model ledger.
     * @returns {Promise<object>} action result.
     */
    function clearLedger() {
      return performAction('ledgerClear', 'notice.ledgerCleared', async () => {
        const result = await postRoute(ROUTES.ledgerClear, {})
        if (result.ok) void refreshDetail()
        return result
      })
    }

    /**
     * Fetch the optional official 30-day workspace export.
     * @returns {Promise<object>} request result.
     */
    function fetchExport() {
      if (storeState.exportBusy) return Promise.resolve({ ok: false, aborted: true })
      setStoreState({ exportBusy: true, notice: null })
      return postRoute(ROUTES.export, { range: EXPORT_RANGE }).then(result => {
        const patch = { exportBusy: false }
        if (result.ok) {
          const exported = result.data ? safeObject(result.data.export) : null
          const current = storeState.detail
          if (exported !== null && current !== null) {
            patch.detail = Object.assign({}, current, { export: exported })
          }
          patch.notice = { tone: 'success', key: 'notice.exportFetched' }
          setStoreState(patch)
          void refreshDetail()
        } else if (result.aborted === true) {
          setStoreState(patch)
        } else {
          const forbidden = result.code === 'usage-export-forbidden'
            || result.code === 'forbidden'
            || result.status === 403
          patch.notice = {
            tone: 'error',
            code: result.code,
            suffixKey: forbidden ? 'models.exportForbiddenHint' : undefined,
          }
          setStoreState(patch)
        }
        return result
      }).catch(() => {
        setStoreState({ exportBusy: false, notice: { tone: 'error', code: 'internal-error' } })
        return { ok: false, code: 'internal-error' }
      })
    }

    /**
     * Start the background status poll: once immediately, then every 15s
     * while the tab is visible, and again when it becomes visible.
     * @returns {() => void} cleanup that clears the timer, listener and requests.
     */
    function startStatusPolling() {
      void refreshStatus()
      if (typeof document === 'undefined') {
        return () => { abortAllRequests() }
      }
      const timer = setInterval(() => {
        if (!document.hidden) void refreshStatus()
      }, STATUS_POLL_MS)
      const onVisibilityChange = () => {
        if (!document.hidden) void refreshStatus()
      }
      document.addEventListener('visibilitychange', onVisibilityChange)
      return () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        abortAllRequests()
      }
    }

    // ==================================================================
    // Section 6 — React hooks (store binding, clock, dialog accessibility)
    // ==================================================================

    /**
     * Subscribe a component to the module-level store.
     * @returns {object} store snapshot.
     */
    function useStore() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    /**
     * Re-render on a fixed local clock tick; interval 0 disables the ticker.
     * @param {number} intervalMs - tick interval in milliseconds.
     * @returns {number} latest sampled timestamp.
     */
    function useNow(intervalMs) {
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        if (!(intervalMs > 0)) return undefined
        const timer = setInterval(() => { setNow(Date.now()) }, intervalMs)
        return () => { clearInterval(timer) }
      }, [intervalMs])
      return now
    }

    /**
     * @param {Element|null} element - candidate focusable.
     * @returns {boolean} whether it is rendered and focusable.
     */
    function isElementVisible(element) {
      if (!element || element.hasAttribute('disabled')) return false
      if (element.getAttribute('aria-hidden') === 'true') return false
      return element.getClientRects().length > 0
    }

    /**
     * Restore focus to whatever was focused before the dialog opened.
     * @param {boolean} open - whether the dialog is open.
     */
    function useReturnFocus(open) {
      const previous = useRef(null)
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const active = document.activeElement
        let restorable = active !== null && active !== undefined
          && typeof active.tagName === 'string' && active.tagName !== 'BODY'
          && typeof active.focus === 'function'
          ? active
          : null
        if (restorable === null) {
          // Browsers that do not focus a clicked button leave focus on the
          // body; fall back to this plugin's own trigger so closing the dialog
          // returns focus to the card.
          const trigger = document.querySelector('.dsh-og-card, .dsh-og-rail-btn')
          if (trigger !== null && typeof trigger.focus === 'function') restorable = trigger
        }
        previous.current = restorable
        return () => {
          const target = previous.current
          previous.current = null
          if (target && typeof target.focus === 'function' && document.contains(target)) {
            try {
              target.focus()
            } catch (error) {
              /* Focus restore is best effort. */
            }
          }
        }
      }, [open])
    }

    /**
     * Trap Tab inside the dialog, close on Escape, and cycle focus when it
     * leaves the dialog.
     * @param {boolean} open - whether the dialog is open.
     * @param {{ current: HTMLElement|null }} dialogRef - dialog element ref.
     * @param {() => void} onEscape - stable close callback.
     */
    function useFocusTrap(open, dialogRef, onEscape) {
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onKeyDown = event => {
          const dialog = dialogRef.current
          if (!dialog) return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onEscape()
            return
          }
          if (event.key !== 'Tab') return
          const candidates = Array.from(dialog.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementVisible)
          if (candidates.length === 0) {
            event.preventDefault()
            dialog.focus()
            return
          }
          const first = candidates[0]
          const last = candidates[candidates.length - 1]
          const active = document.activeElement
          const inside = active instanceof Element && dialog.contains(active)
          if (!inside) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
            return
          }
          if (event.shiftKey && active === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => { document.removeEventListener('keydown', onKeyDown, true) }
      }, [open, dialogRef, onEscape])
    }

    // ==================================================================
    // Section 7 — Shared visuals and the sidebar card
    // ==================================================================

    /**
     * Original ring gauge: a theme-token track with a percent arc.
     * @param {{ percent: number|null, tone: string, size: number }} props - gauge state.
     * @returns {object} svg element.
     */
    function RingGauge(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 18
      const strokeWidth = size >= 28 ? 3 : 2
      const radius = Math.max(1, size / 2 - strokeWidth / 2 - 1)
      const center = size / 2
      const circumference = 2 * Math.PI * radius
      const percent = toPercent(props.percent)
      const clamped = percent === null ? null : Math.max(0, Math.min(100, percent))
      const dash = clamped === null ? 0 : (clamped / 100) * circumference
      const color = TONE_COLOR[props.tone] || TONE_COLOR.muted
      const circleProps = {
        cx: center,
        cy: center,
        r: radius,
        fill: 'none',
        strokeWidth,
        style: { stroke: 'var(--dsw-alias-border-l2)' },
      }
      return h('svg', {
        className: 'dsh-og-ring',
        viewBox: '0 0 ' + size + ' ' + size,
        width: size,
        height: size,
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('circle', circleProps),
        clamped === null ? null : h('circle', {
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          strokeWidth,
          strokeLinecap: 'round',
          strokeDasharray: dash + ' ' + circumference,
          transform: 'rotate(-90 ' + center + ' ' + center + ')',
          style: { stroke: color },
        }))
    }

    /**
     * @returns {object} small chevron svg.
     */
    function ChevronIcon() {
      return h('svg', {
        className: 'dsh-og-chevron',
        viewBox: '0 0 12 12',
        width: 12,
        height: 12,
        'aria-hidden': 'true',
        focusable: 'false',
      }, h('path', {
        d: 'M4.5 2.5 L8 6 L4.5 9.5',
        fill: 'none',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { stroke: 'currentColor' },
      }))
    }

    /**
     * @param {{ size?: number }} props - glyph size.
     * @returns {object} key svg shown on the rail before a key is stored.
     */
    function KeyGlyph(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18
      return h('svg', {
        className: 'dsh-og-keyglyph',
        viewBox: '0 0 20 20',
        width: size,
        height: size,
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('circle', {
          cx: 7,
          cy: 8,
          r: 3.2,
          fill: 'none',
          strokeWidth: 1.5,
          style: { stroke: 'currentColor' },
        }),
        h('path', {
          d: 'M9.4 10.4 L15.5 16.5 M13 14 L15 12 M14.8 15.8 L16.8 13.8',
          fill: 'none',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          style: { stroke: 'currentColor' },
        }))
    }

    /**
     * @returns {object} close (X) svg.
     */
    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        'aria-hidden': 'true',
        focusable: 'false',
      }, h('path', {
        d: 'M4 4 L12 12 M12 4 L4 12',
        fill: 'none',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        style: { stroke: 'currentColor' },
      }))
    }

    /**
     * One progress bar with progressbar semantics. A meter without a number
     * renders an empty track and no aria-valuenow: no fake percentage.
     * @param {{ t: Function, label: string, usage: object|null, large?: boolean }} props - bar state.
     * @returns {object} track element.
     */
    function MeterProgress(props) {
      const t = props.t
      const label = props.label
      const usage = props.usage || null
      const percent = toPercent(usage && usage.percent)
      const tone = toneForUsage(usage)
      const filled = percent === null ? 0 : Math.max(0, Math.min(100, percent))
      const rateLimited = Boolean(usage && usage.status === 'rate-limited')
      const barProps = {
        className: 'dsh-og-meter-track' + (props.large === true ? ' dsh-og-meter-track--lg' : ''),
        role: 'progressbar',
        'aria-label': percent === null
          ? t('meter.progressNoDataAria', { label })
          : t('meter.progressAria', { label, percent: Math.round(percent) }),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
      }
      if (percent !== null) barProps['aria-valuenow'] = Math.round(percent)
      if (rateLimited) barProps['aria-valuetext'] = t('meter.rateLimitedAria', { label })
      return h('span', barProps,
        h('span', {
          className: 'dsh-og-meter-fill dsh-og-meter-fill--' + tone,
          style: { width: filled + '%' },
        }))
    }

    /**
     * One compact meter row inside the wide card.
     * @param {{ t: Function, meterKey: string, usage: object|null }} props - row state.
     * @returns {object} row span.
     */
    function CardMeterRow(props) {
      const t = props.t
      const usage = props.usage
      const percent = toPercent(usage && usage.percent)
      const tone = toneForUsage(usage)
      let percentClass = 'dsh-og-meter-percent'
      if (percent === null) percentClass += ' dsh-og-meter-percent--muted'
      else if (tone === 'warn') percentClass += ' dsh-og-meter-percent--warn'
      else if (tone === 'error') percentClass += ' dsh-og-meter-percent--error'
      return h('span', { className: 'dsh-og-meter-row' },
        h('span', { className: 'dsh-og-meter-label' }, t('meter.' + props.meterKey)),
        h(MeterProgress, { t, label: t('meter.' + props.meterKey + 'Long'), usage }),
        h('span', { className: percentClass }, formatPercent(t, percent)))
    }

    /**
     * Slot entry for `sidebar.footer.action`: the stylesheet plus the wide
     * card or the 56px rail button. The whole card is one `<button>`.
     * @param {{ wide?: boolean, t: Function }} props - slot owner props + t.
     * @returns {object} card element.
     */
    function UsageCard(props) {
      const t = props.t
      const wide = props.wide === true
      const state = useStore()
      const now = useNow(wide ? 5000 : 15000)
      return h(Fragment, null,
        // React renders this string as a <style> text child, not as raw HTML.
        h('style', null, CSS),
        wide
          ? h(WideCard, { t, state, now })
          : h(RailCard, { t, state, now }))
    }

    /**
     * Wide card: header gauge/title/plan/chevron, three meter rows, footer age.
     * @param {{ t: Function, state: object, now: number }} props - render inputs.
     * @returns {object} card element.
     */
    function WideCard(props) {
      const t = props.t
      const state = props.state
      const status = state.status
      const configured = status === null ? null : status.configured === true
      const failure = resolveFailure(t, status, state.statusError)
      const summary = meterSummary(status)
      const fetchedAt = finiteNumber(status && status.usageFetchedAt)
      const receivedAt = finiteNumber(state.statusReceivedAt)
      const ageBase = fetchedAt !== null && fetchedAt > 0 ? fetchedAt : receivedAt
      const updated = ageBase !== null && ageBase > 0
        ? t('card.updated', { age: formatAgo(t, Math.max(0, props.now - ageBase)) })
        : null
      const configuredForAge = configured === true
      // Polling intentionally stops when idle, so age alone is not staleness.
      // Dim only when the official snapshot is old enough to be surprising.
      const staleByAge = configuredForAge && ageBase !== null
        && props.now - ageBase > 24 * 60 * 60 * 1000
      const stale = (failure !== null && status !== null) || staleByAge
      const footerText = failure !== null
        ? t('card.updateFailed')
        : updated !== null
          ? updated
          : t('card.checking')

      let body
      if (status === null && failure !== null) {
        body = h('span', { className: 'dsh-og-connect' },
          h('span', { className: 'dsh-og-connect-text' }, failure.text))
      } else if (status === null) {
        body = h('span', { className: 'dsh-og-skeleton-wrap', 'aria-hidden': 'true' },
          h('span', { className: 'dsh-og-skeleton' }),
          h('span', { className: 'dsh-og-skeleton dsh-og-skeleton--short' }),
          h('span', { className: 'dsh-og-skeleton' }))
      } else if (configured !== true) {
        body = h('span', { className: 'dsh-og-connect' },
          h('span', { className: 'dsh-og-connect-text' }, t('card.connect')),
          h('span', { className: 'dsh-og-connect-cta' }, t('card.setupAction')))
      } else {
        body = h('span', { className: 'dsh-og-card-body' },
          METER_KEYS.map(meterKey => h(CardMeterRow, {
            key: meterKey,
            t,
            meterKey,
            usage: usageMeter(status, meterKey),
          })))
      }

      return h('div', { className: 'dsh-og-host' },
        h('button', {
          type: 'button',
          className: 'dsh-og-card' + (stale ? ' dsh-og-card--stale' : ''),
          title: t('card.openDetail'),
          'aria-haspopup': 'dialog',
          'aria-expanded': state.open === true,
          onClick: () => { openDetail() },
        },
          h('span', { className: 'dsh-og-card-head' },
            h(RingGauge, {
              percent: configured === true ? summary.percent : null,
              tone: summary.tone,
              size: 18,
            }),
            h('span', { className: 'dsh-og-card-title' }, t('card.title')),
            configured === true
              ? h('span', { className: 'dsh-og-card-chip' }, planChip(planOf(status)))
              : null,
            h(ChevronIcon, null)),
          body,
          h('span', { className: 'dsh-og-card-foot' },
            failure !== null
              ? h('span', { className: 'dsh-og-dot', 'aria-hidden': 'true' })
              : null,
            h('span', { className: 'dsh-og-card-foot-text' }, footerText))))
    }

    /**
     * 56px rail button: 36x36 ring with the highest meter percent, a key glyph
     * when unconfigured, and a warning dot after a failed update.
     * @param {{ t: Function, state: object, now: number }} props - render inputs.
     * @returns {object} rail element.
     */
    function RailCard(props) {
      const t = props.t
      const state = props.state
      const status = state.status
      const configured = status === null ? null : status.configured === true
      const failure = resolveFailure(t, status, state.statusError)
      const summary = meterSummary(status)
      const accessibleSummary = railSummary(t, state)
      const percent = configured === true ? summary.percent : null
      const inner = configured === false
        ? h(KeyGlyph, { size: 16 })
        : h('span', { className: 'dsh-og-rail-ring' },
          h(RingGauge, { percent, tone: summary.tone, size: 36 }),
          h('span', { className: 'dsh-og-rail-inner', 'aria-hidden': 'true' },
            percent === null ? t('common.na') : String(Math.round(percent)) + '%'))
      return h('div', { className: 'dsh-og-host dsh-og-host--rail' },
        h('button', {
          type: 'button',
          className: 'dsh-og-rail-btn',
          title: accessibleSummary,
          'aria-label': accessibleSummary,
          'aria-haspopup': 'dialog',
          'aria-expanded': state.open === true,
          onClick: () => { openDetail() },
        },
          inner,
          failure !== null
            ? h('span', { className: 'dsh-og-rail-dot', 'aria-hidden': 'true' })
            : null))
    }

    // ==================================================================
    // Section 8 — Detail dialog shell, key setup, usage meters
    // ==================================================================

    /**
     * aria-live region for action errors and successes.
     * @param {{ t: Function, notice: object|null }} props - notice state.
     * @returns {object} status element.
     */
    function NoticeRegion(props) {
      const notice = props.notice
      const text = noticeText(props.t, notice)
      const tone = notice && notice.tone === 'success'
        ? ' dsh-og-notice--success'
        : notice && notice.tone === 'warn'
          ? ' dsh-og-notice--warn'
          : notice !== null
            ? ' dsh-og-notice--error'
            : ''
      return h('div', {
        className: 'dsh-og-notice' + tone,
        role: 'status',
        'aria-live': 'polite',
      }, text === '' ? null : h(Fragment, null,
        h('span', {
          className: 'dsh-og-dot' + (notice.tone === 'success'
            ? ' dsh-og-dot--success'
            : notice.tone === 'warn'
              ? ' dsh-og-dot--warn'
              : ' dsh-og-dot--error'),
          'aria-hidden': 'true',
        }),
        h('span', { className: 'dsh-og-grow' }, text)))
    }

    /**
     * Password field for the API key. The typed secret is cleared from React
     * state before the request starts; only the Host's masked preview is kept.
     * @param {{ t: Function, autoFocus?: boolean, onSaved?: Function }} props - form options.
     * @returns {object} form element.
     */
    function KeyForm(props) {
      const t = props.t
      const [value, setValue] = useState('')
      const [visible, setVisible] = useState(false)
      const [busy, setBusy] = useState(false)
      const [lengthError, setLengthError] = useState(false)
      const [formatError, setFormatError] = useState(false)
      const [errorCode, setErrorCode] = useState(null)
      const inputRef = useRef(null)
      const generatedId = useId()
      const inputId = 'dsh-og-key-' + generatedId.replace(/[^a-zA-Z0-9_-]/g, '')
      const autoFocus = props.autoFocus === true

      useEffect(() => {
        if (!autoFocus || inputRef.current === null) return
        try {
          inputRef.current.focus()
        } catch (error) {
          /* Focus is best effort. */
        }
      }, [autoFocus])

      const submit = event => {
        if (event) event.preventDefault()
        if (busy) return
        const key = value.trim()
        setErrorCode(null)
        if (key.length < MIN_KEY_LENGTH) {
          // Keep the draft so the user can correct a short paste.
          setLengthError(true)
          return
        }
        setLengthError(false)
        // Match the Host's wire contract before sending: no whitespace or
        // non-printable characters, no NAME=value env line, no quoted wrapper.
        const wrapped = (key.startsWith('"') && key.endsWith('"'))
          || (key.startsWith("'") && key.endsWith("'"))
        if (/[^\x21-\x7e]/.test(key)
          || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(key)
          || wrapped) {
          setFormatError(true)
          return
        }
        setFormatError(false)
        // Never retain the secret in React state after submission.
        setValue('')
        setBusy(true)
        saveKey(key).then(result => {
          setBusy(false)
          if (result && result.ok === true) {
            if (typeof props.onSaved === 'function') props.onSaved()
          } else if (!result || result.aborted !== true) {
            setErrorCode(result && typeof result.code === 'string' ? result.code : 'internal-error')
          }
        })
      }

      const errorTextValue = formatError
        ? t('setup.keyFormat')
        : lengthError
          ? t('setup.keyTooShort')
          : errorCode !== null
            ? errorText(t, errorCode)
            : null

      return h('form', {
        className: 'dsh-og-setup-form',
        onSubmit: submit,
        noValidate: true,
      },
        h('div', { className: 'dsh-og-field' },
          h('label', { className: 'dsh-og-hint', htmlFor: inputId }, t('setup.keyLabel')),
          h('div', { className: 'dsh-og-keyrow' },
            h('input', {
              id: inputId,
              ref: inputRef,
              className: 'dsh-og-input',
              type: visible ? 'text' : 'password',
              value,
              autoComplete: 'new-password',
              spellCheck: false,
              autoCapitalize: 'off',
              autoCorrect: 'off',
              maxLength: MAX_KEY_LENGTH,
              placeholder: t('setup.keyPlaceholder'),
              'aria-label': t('setup.keyLabel'),
              'aria-invalid': errorTextValue !== null ? true : undefined,
              onChange: event => {
                setValue(event.target.value)
                if (lengthError) setLengthError(false)
                if (formatError) setFormatError(false)
                if (errorCode !== null) setErrorCode(null)
              },
            }),
            h('button', {
              type: 'button',
              className: 'dsh-og-btn dsh-og-btn--small',
              'aria-pressed': visible,
              'aria-label': visible ? t('setup.hideKey') : t('setup.showKey'),
              onClick: () => { setVisible(current => !current) },
            }, visible ? t('setup.hideKey') : t('setup.showKey')))),
        errorTextValue !== null
          ? h('p', { className: 'dsh-og-error-text', role: 'alert' }, errorTextValue)
          : null,
        h('div', { className: 'dsh-og-key-actions' },
          h('button', {
            type: 'submit',
            className: 'dsh-og-btn dsh-og-btn--primary',
            disabled: busy || value.trim() === '',
          }, busy ? t('setup.saving') : t('setup.save'))))
    }

    /**
     * Unconfigured state: prominent setup panel with key entry, credential
     * note and the console URL as plain link-like text.
     * @param {{ t: Function }} props - render inputs.
     * @returns {object} section element.
     */
    function SetupPanel(props) {
      const t = props.t
      return h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-setup' },
          h('h3', { className: 'dsh-og-setup-title' }, t('setup.title')),
          h('p', { className: 'dsh-og-setup-body' }, t('setup.body')),
          h(KeyForm, { t, autoFocus: true }),
          h('p', { className: 'dsh-og-hint' }, t('setup.security')),
          h('p', { className: 'dsh-og-hint' },
            t('setup.console') + ' ',
            h('a', {
              className: 'dsh-og-link',
              href: CONSOLE_URL,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, CONSOLE_URL),
            ' — ' + t('setup.consoleHint'))))
    }

    /**
     * One large meter card: label, status chip, percent, progress, reset time.
     * @param {{ t: Function, meterKey: string, usage: object|null }} props - card state.
     * @returns {object} card element.
     */
    function MeterCard(props) {
      const t = props.t
      const usage = props.usage
      const percent = toPercent(usage && usage.percent)
      const label = t('meter.' + props.meterKey + 'Long')
      const reset = formatDateTime(usage && usage.resetsAt)
      return h('div', { className: 'dsh-og-meter-card' },
        h('div', { className: 'dsh-og-meter-card-head' },
          h('span', { className: 'dsh-og-label' }, label),
          h('span', { className: 'dsh-og-chip' }, usageStatusLabel(t, usage))),
        h('div', { className: 'dsh-og-meter-card-value' }, formatPercent(t, percent)),
        h(MeterProgress, { t, label, usage, large: true }),
        h('div', { className: 'dsh-og-meter-card-reset' },
          reset === null ? t('meterCard.noReset') : t('meterCard.reset', { time: reset })))
    }

    /**
     * Three official meters plus their explanatory notes and failure banner.
     * @param {{ t: Function, status: object|null, failure: object|null, onRefresh: Function, refreshing: boolean }} props - clock state.
     * @returns {object} section element.
     */
    function MetersSection(props) {
      const t = props.t
      const failure = props.failure
      return h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-section-head' },
          h('h3', { className: 'dsh-og-section-title' }, t('detail.metersHeading')),
          h('span', { className: 'dsh-og-grow' }),
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            disabled: props.refreshing || props.status === null,
            onClick: () => { props.onRefresh() },
          }, props.refreshing ? t('common.working') : t('common.refresh'))),
        failure !== null
          ? h('div', { className: 'dsh-og-banner dsh-og-banner--error' },
            h('span', { className: 'dsh-og-grow' },
              t('detail.failure', { reason: failure.text }),
              failure.retryAfterMs !== null
                ? ' ' + t('detail.retryAfter', { seconds: Math.max(1, Math.ceil(failure.retryAfterMs / 1000)) })
                : null))
          : null,
        h('div', { className: 'dsh-og-meters' },
          METER_KEYS.map(meterKey => h(MeterCard, {
            key: meterKey,
            t,
            meterKey,
            usage: usageMeter(props.status, meterKey),
          }))),
        h('ul', { className: 'dsh-og-notes' },
          h('li', null, t('meterNote.rolling')),
          h('li', null, t('meterNote.weekly')),
          h('li', null, t('meterNote.weeklyReset')),
          h('li', null, t('meterNote.monthly'))))
    }

    /**
     * Dialog header: gauge, title, plan chip, last-update age, refresh, close.
     * @param {object} props - render inputs.
     * @returns {object} header element.
     */
    function DialogHeader(props) {
      const t = props.t
      const status = props.status
      const configured = status !== null && status.configured === true
      const summary = meterSummary(status)
      return h('div', { className: 'dsh-og-dialog-header' },
        h('div', { className: 'dsh-og-dialog-titlewrap' },
          h('div', { className: 'dsh-og-dialog-title-row' },
            h(RingGauge, { percent: configured ? summary.percent : null, tone: summary.tone, size: 20 }),
            h('h2', { className: 'dsh-og-dialog-title', id: props.titleId }, t('card.title')),
            status !== null
              ? h('span', { className: 'dsh-og-chip' }, planChip(planOf(status)))
              : null),
          h('div', { className: 'dsh-og-dialog-meta' },
            props.updatedText,
            status !== null && typeof status.version === 'string'
              ? ' · ' + t('detail.version', { version: status.version })
              : null)),
        h('div', { className: 'dsh-og-dialog-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            disabled: !configured || props.refreshing || status === null,
            title: t('detail.refreshAria'),
            'aria-label': t('detail.refreshAria'),
            onClick: () => { props.onRefresh() },
          }, props.refreshing ? t('common.working') : t('common.refresh')),
          h('button', {
            type: 'button',
            className: 'dsh-og-icon-btn',
            ref: props.closeButtonRef,
            title: t('detail.closeAria'),
            'aria-label': t('detail.closeAria'),
            onClick: () => { props.onClose() },
          }, h(CloseIcon, null))))
    }

    /**
     * `shell.overlay` entry: centered dialog, rendered only while the store
     * says it is open. Focus is trapped, Escape/mask close, focus restores.
     * @param {{ t: Function }} props - injected translate.
     * @returns {object|null} dialog element or null.
     */
    function DetailOverlay(props) {
      const t = props.t
      const state = useStore()
      const open = state.open === true
      const now = useNow(open ? 5000 : 0)
      const generatedId = useId()
      const titleId = 'dsh-og-dialog-title-' + generatedId.replace(/[^a-zA-Z0-9_-]/g, '')
      const dialogRef = useRef(null)
      const closeButtonRef = useRef(null)
      const openFocusRef = useRef(false)
      const close = useCallback(() => { closeDetail() }, [])
      const status = pickStatus(state)
      const configured = status === null ? null : status.configured === true
      const failure = resolveFailure(t, status, state.statusError)
      const updatedText = updatedAgoText(t, state, now)

      useReturnFocus(open)
      useFocusTrap(open, dialogRef, close)

      // Initial focus: the close button, or the key input when unconfigured
      // (SetupPanel focuses its own input when it mounts).
      useEffect(() => {
        if (!open) {
          openFocusRef.current = false
          return undefined
        }
        if (typeof document === 'undefined' || openFocusRef.current) return undefined
        openFocusRef.current = true
        const timer = setTimeout(() => {
          if (configured === false) return
          const button = closeButtonRef.current
          if (button !== null && typeof button.focus === 'function') {
            try {
              button.focus()
            } catch (error) {
              /* Focus is best effort. */
            }
          }
        }, 0)
        return () => { clearTimeout(timer) }
      }, [open, configured])

      // Keep the aria-live region from going stale.
      useEffect(() => {
        if (state.notice === null) return undefined
        const timer = setTimeout(() => { clearNotice() }, 9000)
        return () => { clearTimeout(timer) }
      }, [state.notice])

      // Fetch detail on open, then every 30s while open and visible.
      useEffect(() => {
        if (!open) return undefined
        let cancelled = false
        const tick = () => {
          if (cancelled) return
          if (typeof document !== 'undefined' && document.hidden) return
          void refreshDetail()
        }
        tick()
        const timer = setInterval(tick, DETAIL_POLL_MS)
        const onVisibilityChange = () => {
          if (typeof document !== 'undefined' && !document.hidden) tick()
        }
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
        return () => {
          cancelled = true
          clearInterval(timer)
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
          if (detailController !== null) {
            detailController.abort()
            detailController = null
          }
        }
      }, [open])

      if (!open) return null

      const onOverlayMouseDown = event => {
        if (event.target === event.currentTarget) close()
      }

      let bodyContent
      if (status === null) {
        const detailErrorCode = state.detail ? null : errorCodeOf(state.detailError)
        if (detailErrorCode !== null) {
          bodyContent = h('section', { className: 'dsh-og-section' },
            h('div', { className: 'dsh-og-banner dsh-og-banner--error' },
              h('span', { className: 'dsh-og-grow' }, errorText(t, detailErrorCode))),
            h('div', { className: 'dsh-og-row' },
              h('button', {
                type: 'button',
                className: 'dsh-og-btn dsh-og-btn--small',
                onClick: () => {
                  void refreshDetail()
                  void refreshStatus()
                },
              }, t('detail.retry'))))
        } else {
          bodyContent = h('section', { className: 'dsh-og-section' },
            h('p', { className: 'dsh-og-hint', role: 'status' }, t('detail.loading')),
            h('div', { className: 'dsh-og-skeleton-wrap', 'aria-hidden': 'true' },
              h('span', { className: 'dsh-og-skeleton' }),
              h('span', { className: 'dsh-og-skeleton dsh-og-skeleton--short' }),
              h('span', { className: 'dsh-og-skeleton' }),
              h('span', { className: 'dsh-og-skeleton' })))
        }
      } else if (configured === false) {
        bodyContent = h(Fragment, null,
          h(SetupPanel, { t }),
          state.detail !== null ? h(CatalogSection, { t, state, status }) : null,
          h(SettingsSection, { t, state, status }))
      } else {
        const detailErrorCode = errorCodeOf(state.detailError)
        bodyContent = h(Fragment, null,
          detailErrorCode !== null
            ? h('div', { className: 'dsh-og-banner dsh-og-banner--warn' },
              h('span', { className: 'dsh-og-grow' },
                t('detail.loadError') + ' ' + errorText(t, detailErrorCode)),
              h('button', {
                type: 'button',
                className: 'dsh-og-btn dsh-og-btn--small',
                onClick: () => { void refreshDetail() },
              }, t('detail.retry')))
            : null,
          state.detail === null && state.detailBusy === true
            ? h('p', { className: 'dsh-og-hint', role: 'status' }, t('detail.loading'))
            : null,
          h(MetersSection, {
            t,
            status,
            failure,
            refreshing: state.actionBusy === 'usage',
            onRefresh: () => { void refreshUsage() },
          }),
          h(ModelsSection, { t, state, status }),
          h(CatalogSection, { t, state, status }),
          h(SettingsSection, { t, state, status }))
      }

      return h('div', {
        className: 'dsh-og-overlay',
        onMouseDown: onOverlayMouseDown,
      },
        h('div', {
          className: 'dsh-og-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'data-shortcut-modal': 'opencode-go',
          'aria-labelledby': titleId,
          tabIndex: -1,
          ref: dialogRef,
        },
          h(DialogHeader, {
            t,
            status,
            titleId,
            updatedText,
            refreshing: state.actionBusy === 'usage',
            closeButtonRef,
            onClose: close,
            onRefresh: () => { void refreshUsage() },
          }),
          h('div', { className: 'dsh-og-dialog-body' },
            h(NoticeRegion, { t, notice: state.notice }),
            bodyContent),
          h('div', { className: 'dsh-og-dialog-footer' }, t('detail.footer'))))
    }

    // ==================================================================
    // Section 9 — Per-model tables (local ledger + official export)
    // ==================================================================

    /**
     * Read one ledger bucket defensively, defaulting missing counters to 0.
     * @param {unknown} value - bucket payload.
     * @returns {object} normalized counters.
     */
    function readMetrics(value) {
      const box = safeObject(value) || {}
      const counter = key => {
        const number = finiteNumber(box[key])
        return number === null ? 0 : number
      }
      return {
        requests: counter('requests'),
        inputTokens: counter('inputTokens'),
        outputTokens: counter('outputTokens'),
        cacheReadTokens: counter('cacheReadTokens'),
        cacheWriteTokens: counter('cacheWriteTokens'),
        reasoningTokens: counter('reasoningTokens'),
        estimatedAllowanceUsd: counter('estimatedAllowanceUsd'),
      }
    }

    /**
     * Join the local ledger with catalog metadata (name, monthly limit).
     * @param {object|null} detail - detail payload.
     * @returns {object[]} table rows.
     */
    function buildLocalRows(detail) {
      const ledger = detail ? safeObject(detail.ledger) : null
      const byModel = ledger ? safeObject(ledger.byModel) : null
      if (byModel === null) return []
      const models = detail && Array.isArray(detail.models) ? detail.models : []
      const metadata = new Map()
      for (const model of models) {
        const row = safeObject(model)
        if (row !== null && typeof row.id === 'string') metadata.set(row.id, row)
      }
      const rows = []
      for (const id of Object.keys(byModel)) {
        const entry = safeObject(byModel[id]) || {}
        const meta = metadata.get(id) || null
        const lastUsedRaw = typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null
        const parsedLastUsed = lastUsedRaw === null ? Number.NaN : Date.parse(lastUsedRaw)
        rows.push({
          id,
          name: meta !== null && typeof meta.name === 'string' && meta.name !== '' ? meta.name : id,
          limit: meta !== null ? finiteNumber(meta.monthlyLimitUsd) : null,
          today: readMetrics(entry.today),
          last30d: readMetrics(entry.last30d),
          lastUsed: lastUsedRaw,
          lastUsedMs: Number.isFinite(parsedLastUsed) ? parsedLastUsed : -1,
        })
      }
      return rows
    }

    /**
     * Flatten the optional official export rows.
     * @param {object|null} exported - export payload.
     * @returns {object[]} table rows.
     */
    function buildOfficialRows(exported) {
      const rows = exported && Array.isArray(exported.rows) ? exported.rows : []
      const result = []
      for (const row of rows) {
        const box = safeObject(row)
        if (box === null) continue
        result.push({
          id: typeof box.model === 'string' && box.model !== '' ? box.model : '—',
          provider: typeof box.provider === 'string' ? box.provider : '',
          requests: finiteNumber(box.requests) || 0,
          inputTokens: finiteNumber(box.inputTokens) || 0,
          outputTokens: finiteNumber(box.outputTokens) || 0,
          costUsd: finiteNumber(box.costUsd) || 0,
        })
      }
      return result
    }

    /**
     * @param {object} row - local row.
     * @param {string} key - sort key.
     * @returns {string|number} sort value.
     */
    function localSortValue(row, key) {
      switch (key) {
        case 'model': return row.name + ' ' + row.id
        case 'limit': return row.limit === null ? Number.NEGATIVE_INFINITY : row.limit
        case 'today': return row.today.requests
        case 'requests30': return row.last30d.requests
        case 'tokens30': return row.last30d.inputTokens + row.last30d.outputTokens
        case 'allowance': return row.last30d.estimatedAllowanceUsd
        case 'lastUsed': return row.lastUsedMs
        default: return 0
      }
    }

    /**
     * @param {object} row - official row.
     * @param {string} key - sort key.
     * @returns {string|number} sort value.
     */
    function officialSortValue(row, key) {
      switch (key) {
        case 'model': return row.id
        case 'requests': return row.requests
        case 'inputTokens': return row.inputTokens
        case 'outputTokens': return row.outputTokens
        case 'cost': return row.costUsd
        default: return 0
      }
    }

    /**
     * Stable-ish sort over a row list; strings compare case-insensitively.
     * @param {object[]} rows - rows to sort.
     * @param {{ key: string, dir: string }} sort - sort state.
     * @param {(row: object, key: string) => (string|number)} valueOf - accessor.
     * @returns {object[]} sorted copy.
     */
    function sortRows(rows, sort, valueOf) {
      const direction = sort.dir === 'asc' ? 1 : -1
      return rows.slice().sort((left, right) => {
        const a = valueOf(left, sort.key)
        const b = valueOf(right, sort.key)
        if (typeof a === 'string' || typeof b === 'string') {
          const av = String(a === null || a === undefined ? '' : a).toLowerCase()
          const bv = String(b === null || b === undefined ? '' : b).toLowerCase()
          return av < bv ? -direction : av > bv ? direction : 0
        }
        return a === b ? 0 : a < b ? -direction : direction
      })
    }

    /**
     * Case-insensitive substring filter over selected fields.
     * @param {object[]} rows - candidate rows.
     * @param {string} search - raw search text.
     * @param {(row: object) => Array<string>} fields - searchable fields.
     * @returns {object[]} filtered rows.
     */
    function filterBySearch(rows, search, fields) {
      const needle = typeof search === 'string' ? search.trim().toLowerCase() : ''
      if (needle === '') return rows
      return rows.filter(row => fields(row).some(field =>
        typeof field === 'string' && field.toLowerCase().includes(needle)))
    }

    /**
     * Clickable sortable column header.
     * @param {{ label: string, sortKey: string, sort: object, onSort: Function }} props - header state.
     * @returns {object} th element.
     */
    function SortableHeader(props) {
      const active = props.sort.key === props.sortKey
      return h('th', {
        scope: 'col',
        'aria-sort': active ? (props.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
      }, h('button', {
        type: 'button',
        className: 'dsh-og-th-btn',
        onClick: () => { props.onSort(props.sortKey) },
      },
        props.label,
        h('span', { className: 'dsh-og-sort-ind', 'aria-hidden': 'true' },
          active ? (props.sort.dir === 'asc' ? '↑' : '↓') : '')))
    }

    /**
     * Two-line model cell: display name over the stable model id.
     * @param {{ name: string, sub: string|null, description?: string|null }} props - cell content.
     * @returns {object} td element.
     */
    function ModelNameCell(props) {
      return h('td', {
        className: 'dsh-og-cell-model',
        title: typeof props.description === 'string' && props.description !== '' ? props.description : undefined,
      },
        h('span', { className: 'dsh-og-cell-strong' }, props.name),
        props.sub !== null && props.sub !== '' ? h('span', { className: 'dsh-og-cell-sub' }, props.sub) : null)
    }

    /**
     * Per-model usage: local tracked ledger by default, the optional official
     * export as a comparison. Searchable; sortable headers toggle asc/desc.
     * @param {{ t: Function, state: object, status: object }} props - render inputs.
     * @returns {object} section element.
     */
    function ModelsSection(props) {
      const t = props.t
      const detail = props.state.detail
      const [tab, setTab] = useState('local')
      const [search, setSearch] = useState('')
      const [localSort, setLocalSort] = useState(() => ({ key: 'allowance', dir: 'desc' }))
      const [officialSort, setOfficialSort] = useState(() => ({ key: 'cost', dir: 'desc' }))

      const localRows = useMemo(() => buildLocalRows(detail), [detail])
      const exported = detail ? safeObject(detail.export) : null
      const officialRows = useMemo(() => buildOfficialRows(exported), [exported])
      const ledger = detail ? safeObject(detail.ledger) : null
      const ledgerDays = ledger ? finiteNumber(ledger.days) : null
      const plan = planOf(props.status)
      const exportFetchedAt = exported ? formatDateTime(exported.fetchedAt) : null

      useEffect(() => {
        if (tab === 'official' && exported === null) setTab('local')
      }, [tab, exported])

      const visibleLocal = useMemo(
        () => sortRows(filterBySearch(localRows, search, row => [row.name, row.id]), localSort, localSortValue),
        [localRows, search, localSort],
      )
      const visibleOfficial = useMemo(
        () => sortRows(filterBySearch(officialRows, search, row => [row.id, row.provider]), officialSort, officialSortValue),
        [officialRows, search, officialSort],
      )

      const toggleLocalSort = key => {
        setLocalSort(current => ({ key, dir: current.key === key && current.dir === 'desc' ? 'asc' : 'desc' }))
      }
      const toggleOfficialSort = key => {
        setOfficialSort(current => ({ key, dir: current.key === key && current.dir === 'desc' ? 'asc' : 'desc' }))
      }
      const fetchingExport = props.state.exportBusy === true

      const localTable = h(Fragment, null,
        h('div', { className: 'dsh-og-table-wrap' },
          h('table', { className: 'dsh-og-table' },
            h('thead', null,
              h('tr', null,
                h(SortableHeader, { label: t('models.colModel'), sortKey: 'model', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.limitPlan', { plan: planLabel(t, plan) }), sortKey: 'limit', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.colToday'), sortKey: 'today', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.colRequests30'), sortKey: 'requests30', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.colTokens30'), sortKey: 'tokens30', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.colAllowance'), sortKey: 'allowance', sort: localSort, onSort: toggleLocalSort }),
                h(SortableHeader, { label: t('models.colLastUsed'), sortKey: 'lastUsed', sort: localSort, onSort: toggleLocalSort }))),
            h('tbody', null,
              visibleLocal.map(row => h('tr', { key: row.id },
                h(ModelNameCell, { name: row.name, sub: row.name === row.id ? null : row.id }),
                h('td', { className: 'dsh-og-num' }, row.limit === null ? '—' : formatUsd(row.limit)),
                h('td', { className: 'dsh-og-num' }, t('models.todayCell', {
                  requests: formatCount(row.today.requests),
                  input: formatCount(row.today.inputTokens),
                  output: formatCount(row.today.outputTokens),
                })),
                h('td', { className: 'dsh-og-num' }, formatCount(row.last30d.requests)),
                h('td', { className: 'dsh-og-num' }, t('models.tokensCell', {
                  input: formatCount(row.last30d.inputTokens),
                  output: formatCount(row.last30d.outputTokens),
                })),
                h('td', { className: 'dsh-og-num' }, formatUsdEstimate(row.last30d.estimatedAllowanceUsd)),
                h('td', { className: 'dsh-og-num' }, row.lastUsed === null
                  ? t('models.never')
                  : (formatDateTime(row.lastUsed) || t('models.never')))))))),
        visibleLocal.length === 0
          ? h('div', { className: 'dsh-og-empty' },
            localRows.length === 0 ? t('models.emptyLocal') : t('models.emptySearch'))
          : null)

      const totals = exported ? safeObject(exported.totals) : null
      const totalCost = totals ? finiteNumber(totals.costUsd) : null
      const officialTable = h(Fragment, null,
        h('div', { className: 'dsh-og-table-wrap' },
          h('table', { className: 'dsh-og-table' },
            h('thead', null,
              h('tr', null,
                h(SortableHeader, { label: t('models.colModel'), sortKey: 'model', sort: officialSort, onSort: toggleOfficialSort }),
                h(SortableHeader, { label: t('models.colRequests'), sortKey: 'requests', sort: officialSort, onSort: toggleOfficialSort }),
                h(SortableHeader, { label: t('models.colInputTokens'), sortKey: 'inputTokens', sort: officialSort, onSort: toggleOfficialSort }),
                h(SortableHeader, { label: t('models.colOutputTokens'), sortKey: 'outputTokens', sort: officialSort, onSort: toggleOfficialSort }),
                h(SortableHeader, { label: t('models.colCost'), sortKey: 'cost', sort: officialSort, onSort: toggleOfficialSort }))),
            h('tbody', null,
              visibleOfficial.map((row, index) => h('tr', { key: row.id + ':' + String(index) },
                h(ModelNameCell, { name: row.id, sub: row.provider === '' ? null : row.provider }),
                h('td', { className: 'dsh-og-num' }, formatCount(row.requests)),
                h('td', { className: 'dsh-og-num' }, formatCount(row.inputTokens)),
                h('td', { className: 'dsh-og-num' }, formatCount(row.outputTokens)),
                h('td', { className: 'dsh-og-num' }, row.costUsd > 0 ? formatUsd(row.costUsd) : '—')))),
            h('tfoot', null,
              h('tr', null,
                h('td', null, t('models.totalRow')),
                h('td', { className: 'dsh-og-num' }, formatCount(totals ? totals.requests : 0)),
                h('td', { className: 'dsh-og-num' }, formatCount(totals ? totals.inputTokens : 0)),
                h('td', { className: 'dsh-og-num' }, formatCount(totals ? totals.outputTokens : 0)),
                h('td', { className: 'dsh-og-num' }, totalCost !== null && totalCost > 0 ? formatUsd(totalCost) : '—'))))),
        visibleOfficial.length === 0
          ? h('div', { className: 'dsh-og-empty' },
            officialRows.length === 0 ? t('models.emptyOfficial') : t('models.emptySearch'))
          : null)

      return h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-section-head' },
          h('h3', { className: 'dsh-og-section-title' }, t('detail.modelsHeading')),
          ledgerDays !== null
            ? h('span', { className: 'dsh-og-section-sub' }, t('models.localMeta', { days: ledgerDays }))
            : null,
          h('span', { className: 'dsh-og-grow' }),
          h('div', { className: 'dsh-og-seg' },
            h('button', {
              type: 'button',
              className: 'dsh-og-seg-btn' + (tab === 'local' ? ' dsh-og-seg-btn--active' : ''),
              'aria-pressed': tab === 'local',
              onClick: () => { setTab('local') },
            }, t('models.toggleLocal')),
            h('button', {
              type: 'button',
              className: 'dsh-og-seg-btn' + (tab === 'official' ? ' dsh-og-seg-btn--active' : ''),
              'aria-pressed': tab === 'official',
              disabled: exported === null,
              title: exported === null ? t('models.officialDisabled') : undefined,
              onClick: () => { setTab('official') },
            }, t('models.toggleOfficial')))),
        h('div', { className: 'dsh-og-searchrow' },
          h('input', {
            className: 'dsh-og-input dsh-og-input--search',
            type: 'search',
            value: search,
            placeholder: t('models.searchPlaceholder'),
            'aria-label': t('models.searchPlaceholder'),
            onChange: event => { setSearch(event.target.value) },
          }),
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            disabled: fetchingExport || props.status === null || props.status.configured !== true,
            onClick: () => {
              void fetchExport().then(result => {
                if (result && result.ok === true) setTab('official')
              })
            },
          }, fetchingExport ? t('models.fetchingExport') : t('models.fetchExport'))),
        tab === 'local' ? localTable : officialTable,
        tab === 'official'
          ? h('p', { className: 'dsh-og-table-note' },
            t('models.officialNote'),
            exportFetchedAt !== null ? ' · ' + t('models.exportMeta', { time: exportFetchedAt }) : '')
          : null)
    }

    // ==================================================================
    // Section 10 — Model catalog table
    // ==================================================================

    /**
     * @param {unknown} model - catalog model row.
     * @returns {string} input modality summary.
     */
    function inputModalities(t, model) {
      const box = safeObject(model)
      const list = box && Array.isArray(box.input) ? box.input : []
      const labels = list.map(value => modalityLabel(t, value))
      return labels.length === 0 ? '—' : labels.join(', ')
    }

    /**
     * @param {unknown} model - catalog model row.
     * @returns {string} reasoning level summary.
     */
    function reasoningLevels(model) {
      const box = safeObject(model)
      const list = box && Array.isArray(box.reasoning) ? box.reasoning : []
      const labels = list.filter(value => typeof value === 'string' && value !== '')
      return labels.length === 0 ? '—' : labels.join(', ')
    }

    /**
     * @param {(key: string, params?: object) => string} t - bound translate.
     * @param {unknown} model - catalog model row.
     * @returns {string} per-million-token price summary.
     */
    function priceSummary(t, model) {
      const box = safeObject(model)
      const price = box ? safeObject(box.price) : null
      const input = price ? formatPrice(price.input) : null
      const output = price ? formatPrice(price.output) : null
      if (input === null && output === null) return '—'
      return t('catalog.price', { input: input === null ? '—' : input, output: output === null ? '—' : output })
    }

    /**
     * Catalog metadata: count, fetched time, manual refresh, search table of
     * context window, max output, modalities, reasoning, price, limit, free.
     * @param {{ t: Function, state: object, status: object|null }} props - render inputs.
     * @returns {object} section element.
     */
    function CatalogSection(props) {
      const t = props.t
      const status = props.status
      const detail = props.state.detail
      const [search, setSearch] = useState('')
      const models = useMemo(() => {
        const source = detail && Array.isArray(detail.models) ? detail.models : []
        return source.filter(model => safeObject(model) !== null)
      }, [detail])
      const catalog = status ? safeObject(status.catalog) : null
      const count = catalog ? finiteNumber(catalog.count) : null
      const fetchedAt = catalog ? formatDateTime(catalog.fetchedAt) : null
      const visible = useMemo(
        () => filterBySearch(models, search, model => [
          typeof model.name === 'string' ? model.name : '',
          typeof model.id === 'string' ? model.id : '',
        ]),
        [models, search],
      )
      const refreshing = props.state.actionBusy === 'catalog'

      return h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-section-head' },
          h('h3', { className: 'dsh-og-section-title' }, t('detail.catalogHeading')),
          h('span', { className: 'dsh-og-section-sub' },
            t('catalog.count', { count: count === null ? models.length : count }),
            ' · ',
            fetchedAt === null ? t('catalog.never') : t('catalog.fetchedAt', { time: fetchedAt })),
          h('span', { className: 'dsh-og-grow' }),
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            disabled: refreshing || status === null || status.configured !== true,
            onClick: () => { void refreshCatalog() },
          }, refreshing ? t('catalog.refreshing') : t('catalog.refresh'))),
        h('div', { className: 'dsh-og-searchrow' },
          h('input', {
            className: 'dsh-og-input dsh-og-input--search',
            type: 'search',
            value: search,
            placeholder: t('catalog.searchPlaceholder'),
            'aria-label': t('catalog.searchPlaceholder'),
            onChange: event => { setSearch(event.target.value) },
          })),
        models.length === 0
          ? h('div', { className: 'dsh-og-empty' }, t('catalog.empty'))
          : h(Fragment, null,
            h('div', { className: 'dsh-og-table-wrap' },
              h('table', { className: 'dsh-og-table' },
                h('thead', null,
                  h('tr', null,
                    h('th', { scope: 'col' }, t('catalog.colModel')),
                    h('th', { scope: 'col' }, t('catalog.colContext')),
                    h('th', { scope: 'col' }, t('catalog.colMaxOutput')),
                    h('th', { scope: 'col' }, t('catalog.colInput')),
                    h('th', { scope: 'col' }, t('catalog.colReasoning')),
                    h('th', { scope: 'col' }, t('catalog.colPrice')),
                    h('th', { scope: 'col' }, t('catalog.colLimit')),
                    h('th', { scope: 'col' }, t('catalog.colFree')))),
                h('tbody', null,
                  visible.map(model => {
                    const row = safeObject(model)
                    const id = typeof row.id === 'string' ? row.id : ''
                    const name = typeof row.name === 'string' && row.name !== '' ? row.name : id
                    const monthlyLimit = row ? finiteNumber(row.monthlyLimitUsd) : null
                    const free = row ? row.free === true : false
                    return h('tr', { key: id },
                      h(ModelNameCell, {
                        name,
                        sub: name === id ? null : id,
                        description: typeof row.description === 'string' ? row.description : null,
                      }),
                      h('td', { className: 'dsh-og-num' }, formatCount(row.contextWindow)),
                      h('td', { className: 'dsh-og-num' }, formatCount(row.maxOutputTokens)),
                      h('td', null, inputModalities(t, row)),
                      h('td', null, reasoningLevels(row)),
                      h('td', { className: 'dsh-og-num' }, priceSummary(t, row)),
                      h('td', { className: 'dsh-og-num' }, monthlyLimit === null ? '—' : formatUsd(monthlyLimit)),
                      h('td', null, free
                        ? h('span', { className: 'dsh-og-badge dsh-og-badge--free' }, t('catalog.free'))
                        : '—'))
                  })))),
            visible.length === 0
              ? h('div', { className: 'dsh-og-empty' }, t('models.emptySearch'))
              : null))
    }

    // ==================================================================
    // Section 11 — Settings, key management, diagnostics, manual setup
    // ==================================================================

    /**
     * Inline two-step confirmation (no window.confirm): the button becomes a
     * confirm bar with Confirm/Cancel.
     * @param {{ t: Function, label: string, confirmText: string, onConfirm: Function, tone?: string, disabled?: boolean }} props - button state.
     * @returns {object} button or confirm bar.
     */
    function ConfirmButton(props) {
      const t = props.t
      const [confirming, setConfirming] = useState(false)
      const danger = props.tone === 'danger'
      if (!confirming) {
        return h('button', {
          type: 'button',
          className: 'dsh-og-btn dsh-og-btn--small' + (danger ? ' dsh-og-btn--danger' : ''),
          disabled: props.disabled === true,
          onClick: () => { setConfirming(true) },
        }, props.label)
      }
      return h('span', { className: 'dsh-og-confirm' },
        h('span', { className: 'dsh-og-confirm-text' }, props.confirmText),
        h('button', {
          type: 'button',
          className: 'dsh-og-btn dsh-og-btn--small' + (danger ? ' dsh-og-btn--danger' : ' dsh-og-btn--primary'),
          disabled: props.disabled === true,
          onClick: () => {
            setConfirming(false)
            if (typeof props.onConfirm === 'function') props.onConfirm()
          },
        }, t('common.confirm')),
        h('button', {
          type: 'button',
          className: 'dsh-og-btn dsh-og-btn--small',
          onClick: () => { setConfirming(false) },
        }, t('common.cancel')))
    }

    /**
     * Manual-setup fallback used when the Host cannot write those settings.
     * Clipboard write is best effort; failure shows a status line and never
     * throws. The values are plain text the user can select.
     * @param {{ t: Function }} props - render inputs.
     * @returns {object} panel element.
     */
    function ManualSetup(props) {
      const t = props.t
      const manual = safeObject(props.manual)
      const modelIds = Array.isArray(props.models)
        ? props.models
          .map(model => safeObject(model))
          .filter(model => model !== null && typeof model.id === 'string' && model.id !== '')
          .map(model => model.id)
        : []
      const modelText = modelIds.length === 0
        ? '—'
        : modelIds.slice(0, 20).join(', ') + (modelIds.length > 20 ? ` +${String(modelIds.length - 20)}` : '')
      const [copyState, setCopyState] = useState('idle')
      useEffect(() => {
        if (copyState === 'idle') return undefined
        const timer = setTimeout(() => { setCopyState('idle') }, 4000)
        return () => { clearTimeout(timer) }
      }, [copyState])
      const values = [
        [t('manual.providerId'), manual && typeof manual.providerId === 'string' ? manual.providerId : PROVIDER_ID],
        [t('manual.displayName'), manual && typeof manual.displayName === 'string' ? manual.displayName : PROVIDER_DISPLAY_NAME],
        [t('manual.baseUrl'), manual && typeof manual.baseURL === 'string' ? manual.baseURL : CHAT_BASE_URL],
        [t('manual.protocol'), t('manual.protocolValue')],
        [t('manual.credentialRef'), manual && typeof manual.credentialRef === 'string' ? manual.credentialRef : CREDENTIAL_REF],
        [t('manual.models'), modelText],
      ]
      const copy = () => {
        const text = values.map(pair => pair[0] + ': ' + pair[1]).join('\n')
        const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
        if (!clipboard || typeof clipboard.writeText !== 'function') {
          setCopyState('failed')
          return
        }
        clipboard.writeText(text).then(
          () => { setCopyState('copied') },
          () => { setCopyState('failed') },
        )
      }
      return h('div', { className: 'dsh-og-manual' },
        h('div', { className: 'dsh-og-manual-title' }, t('manual.title')),
        h('p', { className: 'dsh-og-hint' }, t('manual.body')),
        h('div', { className: 'dsh-og-kv' },
          values.map(pair => h(Fragment, { key: pair[0] },
            h('span', { className: 'dsh-og-kv-label' }, pair[0]),
            h('span', { className: 'dsh-og-kv-value dsh-og-mono' }, pair[1])))),
        h('div', { className: 'dsh-og-row' },
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            onClick: copy,
          }, t('manual.copy')),
          copyState === 'idle'
            ? null
            : h('span', {
              className: 'dsh-og-hint',
              role: 'status',
              'aria-live': 'polite',
            }, copyState === 'copied' ? t('manual.copied') : t('manual.copyFailed'))))
    }

    /**
     * Settings + key management + provider diagnostics. Keeps a local draft
     * that syncs from fresh status only while the user has not edited it.
     * @param {{ t: Function, state: object, status: object }} props - render inputs.
     * @returns {object} two-section fragment.
     */
    function SettingsSection(props) {
      const t = props.t
      const status = props.status
      const capability = props.state.capability || {}
      const actionBusy = props.state.actionBusy
      const planValue = planOf(status)
      const activeValue = intervalSeconds(status && status.intervals ? status.intervals.activeMs : null)
      const idleValue = intervalSeconds(status && status.intervals ? status.intervals.idleMs : null)
      const [draftPlan, setDraftPlan] = useState(planValue)
      const [draftActive, setDraftActive] = useState(String(activeValue))
      const [draftIdle, setDraftIdle] = useState(String(idleValue))
      const [dirty, setDirty] = useState(false)
      const [formErrorKey, setFormErrorKey] = useState(null)
      const [replacingKey, setReplacingKey] = useState(false)
      const generatedId = useId()
      const idBase = 'dsh-og-settings-' + generatedId.replace(/[^a-zA-Z0-9_-]/g, '')

      useEffect(() => {
        if (dirty) return
        setDraftPlan(planValue)
        setDraftActive(String(activeValue))
        setDraftIdle(String(idleValue))
      }, [dirty, planValue, activeValue, idleValue])

      const credential = status ? safeObject(status.credential) : null
      const provider = status ? safeObject(status.provider) : null
      const providerErrorCode = provider && typeof provider.errorCode === 'string' ? provider.errorCode : null
      const providerUnavailable = capability.providerUnavailable === true
        || providerErrorCode === 'provider-unwritable'
        || providerErrorCode === 'provider-conflict'
      const credentialUnavailable = credential !== null && credential.available === false
      const manualFallback = capability.settingsUnavailable === true
        || providerUnavailable
        || credentialUnavailable
        || (provider !== null && provider.configured !== true && status !== null && status.configured === true)
      const keyConfigured = status !== null && status.configured === true
      const masked = credential && typeof credential.masked === 'string' && credential.masked !== ''
        ? credential.masked
        : null
      const source = credential && typeof credential.source === 'string' ? credential.source : null
      const sourceLabel = source === 'file'
        ? t('key.sourceFile')
        : source === 'env'
          ? t('key.sourceEnv')
          : t('key.sourceUnknown')

      const submitSettings = () => {
        const activeSeconds = Number(draftActive)
        const idleSeconds = Number(draftIdle)
        if (!Number.isInteger(activeSeconds) || activeSeconds < MIN_INTERVAL_SEC || activeSeconds > MAX_INTERVAL_SEC
          || !Number.isInteger(idleSeconds) || idleSeconds < MIN_INTERVAL_SEC || idleSeconds > MAX_INTERVAL_SEC) {
          setFormErrorKey('settings.intervalRange')
          return
        }
        setFormErrorKey(null)
        saveSettings(draftPlan, activeSeconds, idleSeconds).then(result => {
          if (result && result.ok === true) setDirty(false)
        })
      }

      const settingsSection = h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-section-head' },
          h('h3', { className: 'dsh-og-section-title' }, t('detail.settingsHeading')),
          h('span', { className: 'dsh-og-section-sub' }, t('settings.planHint'))),
        h('div', { className: 'dsh-og-two-col' },
          h('div', { className: 'dsh-og-field' },
            h('label', { className: 'dsh-og-hint', htmlFor: idBase + '-plan' }, t('settings.plan')),
            h('select', {
              id: idBase + '-plan',
              className: 'dsh-og-select',
              value: draftPlan,
              onChange: event => {
                setDraftPlan(event.target.value)
                setDirty(true)
              },
            }, PLANS.map(plan => h('option', { key: plan, value: plan }, planLabel(t, plan))))),
          h('div', { className: 'dsh-og-field' },
            h('label', { className: 'dsh-og-hint', htmlFor: idBase + '-active' },
              t('settings.activeInterval') + ' (' + t('settings.secondsUnit') + ')'),
            h('input', {
              id: idBase + '-active',
              className: 'dsh-og-input dsh-og-input--number',
              type: 'number',
              inputMode: 'numeric',
              min: MIN_INTERVAL_SEC,
              max: MAX_INTERVAL_SEC,
              step: 1,
              value: draftActive,
              'aria-invalid': formErrorKey !== null ? true : undefined,
              'aria-describedby': formErrorKey !== null ? idBase + '-settings-error' : undefined,
              onChange: event => {
                setDraftActive(event.target.value)
                setDirty(true)
                if (formErrorKey !== null) setFormErrorKey(null)
              },
            })),
          h('div', { className: 'dsh-og-field' },
            h('label', { className: 'dsh-og-hint', htmlFor: idBase + '-idle' },
              t('settings.idleInterval') + ' (' + t('settings.secondsUnit') + ')'),
            h('input', {
              id: idBase + '-idle',
              className: 'dsh-og-input dsh-og-input--number',
              type: 'number',
              inputMode: 'numeric',
              min: MIN_INTERVAL_SEC,
              max: MAX_INTERVAL_SEC,
              step: 1,
              value: draftIdle,
              'aria-invalid': formErrorKey !== null ? true : undefined,
              'aria-describedby': formErrorKey !== null ? idBase + '-settings-error' : undefined,
              onChange: event => {
                setDraftIdle(event.target.value)
                setDirty(true)
                if (formErrorKey !== null) setFormErrorKey(null)
              },
            }))),
        formErrorKey !== null
          ? h('p', { id: idBase + '-settings-error', className: 'dsh-og-error-text', role: 'alert' }, t(formErrorKey))
          : null,
        h('div', { className: 'dsh-og-row' },
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--primary dsh-og-btn--small',
            disabled: actionBusy === 'settings',
            onClick: submitSettings,
          }, actionBusy === 'settings' ? t('settings.saving') : t('settings.save'))),
        h('div', { className: 'dsh-og-row dsh-og-row--between' },
          h('span', { className: 'dsh-og-label' }, t('key.manage')),
          masked !== null
            ? h('span', { className: 'dsh-og-mono' }, masked)
            : keyConfigured
              ? h('span', { className: 'dsh-og-hint' }, t('key.configuredNoPreview'))
              : h('span', { className: 'dsh-og-hint' }, t('key.notConfigured'))),
        h('div', { className: 'dsh-og-row' },
          h('span', { className: 'dsh-og-hint' }, t('key.source') + ': ' + sourceLabel),
          h('span', { className: 'dsh-og-grow' }),
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            onClick: () => { setReplacingKey(current => !current) },
          }, replacingKey ? t('common.cancel') : t('key.replace')),
          h(ConfirmButton, {
            t,
            label: t('key.remove'),
            confirmText: t('key.removeConfirm'),
            tone: 'danger',
            disabled: actionBusy === 'keyClear' || !keyConfigured || source === 'env',
            onConfirm: () => { void clearKey() },
          })),
        source === 'env'
          ? h('p', { className: 'dsh-og-hint' }, t('key.envManaged'))
          : null,
        replacingKey
          ? h('div', { className: 'dsh-og-setup' },
            h(KeyForm, {
              t,
              autoFocus: true,
              onSaved: () => { setReplacingKey(false) },
            }))
          : null)

      const diagnosticsSection = h('section', { className: 'dsh-og-section' },
        h('div', { className: 'dsh-og-section-head' },
          h('h3', { className: 'dsh-og-section-title' }, t('detail.diagnosticsHeading'))),
        h('div', { className: 'dsh-og-kv' },
          h('span', { className: 'dsh-og-kv-label' }, t('diag.provider')),
          h('span', { className: 'dsh-og-kv-value' },
            provider && provider.configured === true ? t('common.yes') : t('common.no')),
          h('span', { className: 'dsh-og-kv-label' }, t('diag.endpoint')),
          h('span', { className: 'dsh-og-kv-value' },
            provider && provider.configured === true && provider.endpointOfficial === true
              ? t('diag.endpointOfficial')
              : '—'),
          h('span', { className: 'dsh-og-kv-label' }, t('diag.modelCount')),
          h('span', { className: 'dsh-og-kv-value' },
            provider ? formatCount(provider.modelCount) : '—'),
          h('span', { className: 'dsh-og-kv-label' }, t('diag.settingsNs')),
          h('span', { className: 'dsh-og-kv-value dsh-og-mono' },
            provider && typeof provider.settingsNs === 'string' ? provider.settingsNs : '—')),
        provider !== null && provider.configured !== true
          ? h('p', { className: 'dsh-og-banner dsh-og-banner--warn' }, t('diag.providerMissing'))
          : null,
        provider !== null && provider.configured === true && provider.endpointOfficial !== true
          ? h('p', { className: 'dsh-og-banner dsh-og-banner--warn' }, t('diag.endpointEdited'))
          : null,
        providerErrorCode !== null
          ? h('p', { className: 'dsh-og-banner dsh-og-banner--warn' }, errorText(t, providerErrorCode))
          : null,
        h('div', { className: 'dsh-og-row' },
          h('button', {
            type: 'button',
            className: 'dsh-og-btn dsh-og-btn--small',
            disabled: actionBusy === 'providerEnsure',
            onClick: () => { void ensureProvider() },
          }, actionBusy === 'providerEnsure' ? t('common.working') : t('diag.ensure')),
          h(ConfirmButton, {
            t,
            label: t('diag.refreshModels'),
            confirmText: t('diag.refreshModelsConfirm'),
            disabled: actionBusy === 'providerModels',
            onConfirm: () => { void applyProviderModels() },
          }),
          h(ConfirmButton, {
            t,
            label: t('diag.removeProvider'),
            confirmText: t('diag.removeProviderConfirm'),
            tone: 'danger',
            disabled: actionBusy === 'providerRemove' || !(provider && provider.configured === true),
            onConfirm: () => { void removeProvider() },
          })),
        h('div', { className: 'dsh-og-row' },
          h(ConfirmButton, {
            t,
            label: t('ledger.clear'),
            confirmText: t('ledger.clearConfirm'),
            tone: 'danger',
            disabled: actionBusy === 'ledgerClear',
            onConfirm: () => { void clearLedger() },
          })),
        capability.settingsUnavailable === true
          ? h('p', { className: 'dsh-og-hint' }, t('settings.unavailable'))
          : null,
        manualFallback
          ? h(ManualSetup, {
            t,
            manual: props.state.detail ? safeObject(props.state.detail.manualSetup) : null,
            models: props.state.detail ? props.state.detail.models : null,
          })
          : null)

      return h(Fragment, null, settingsSection, diagnosticsSection)
    }

    // ==================================================================
    // Section 12 — Plugin entry: dictionaries, slot registrations, polling
    // ==================================================================

    return {
      inject: ['slots', 'locale'],
      /**
       * Register the locale dictionaries, the sidebar card, the detail
       * overlay, and the background status poll.
       * @param {object} ctx - DSH Client plugin context.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'opencode-go: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'opencode-go',
          order: 10,
          locale: NS,
          inject: () => ({ t }),
        }, UsageCard))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'opencode-go.detail',
          order: 40,
          locale: NS,
          inject: () => ({ t }),
        }, DetailOverlay))

        ctx.effect(() => startStatusPolling(), 'opencode-go: status polling')
      },
    }
  },
})
