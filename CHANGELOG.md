# Changelog

All notable changes to `dsh-opencode-go` are documented in this file. The format follows Keep a Changelog, and the project uses Semantic Versioning.

## [0.4.0] - 2026-12-24

Compatibility update for DeepSeek Harness `0.4.0-alpha.1`.

### Changed

- **DSH requirement.** `engines.dsh` is now `^0.4.0-alpha.1`, matching the installed DSH `0.4.0-alpha.1` prerelease line. DSH `0.3.x` and older are refused by the compatibility check; Node remains `>=22`.
- **Session-status hook dependency.** The Client plugin now injects `uiSession:sessionStatus` and lists `@deepseek-ai/dsh-client-ui-session-status` in `dsh.client.inject`, so the `useSessionStatus` hook used for turn-end refreshes loads before the card and reloads with it, as required by the current DSH session-status package reference.

### Compatibility

- Verified against DSH `0.4.0-alpha.1` using the installed upgrade guide and package sources. The 0.4.0-alpha.1 guides were checked: associated service keys (the plugin uses no dotted associated keys; the new dependency uses `:`), event listener options (the plugin passes no boolean `prepend` argument), pi-ai 1.11 model catalog removals, and the 0.3.0-rc.4 credentials startup requirement (the plugin already injects `credentials`).
- Host contracts used by the plugin remain compatible: `webServer.register` with `auth: 'required'` and an owner Peer, `settings.describe`/`mutate` path operations, the `llm-pi-ai` provider profile schema (`api: 'openai-completions'`, `baseURL`, explicit `models`), `llm-pi-ai/request-headers`, `llm/stream`, `credentials/reference-updated`, and `agent/status`.
- The provider row already declares its wire protocol, endpoint and complete model rows, so the pi-ai 1.11 removal of built-in `opencode-go` catalog entries does not affect the plugin's dynamically fetched official model list.
- The Client slots `sidebar.footer.action` and `shell.overlay` still exist with the same owner props (`wide` and an empty owner object), and `useSessionStatus` still exposes the running status map used by the card.

## [0.3.5] - 2026-12-24

Security, credential-lifecycle, and quota-synchronization hardening after a full user/QA/security audit.

### Fixed

- **No credential leak to edited provider endpoints.** Save-key now refuses when the existing `opencode-go` provider row uses a non-official `baseURL`, provider writes refuse drifted rows, and the `llm-pi-ai/request-headers` hook blocks `opencode-go` inference before dispatch unless the resolved endpoint is exactly `https://opencode.ai/inference/go/openai/v1`. Setup and detail views show the drift warning prominently.
- **Key replacement race.** Saving or externally changing a key now stops the scheduler, aborts in-flight requests, bumps a credential epoch, resets failure/backoff/cooldown state, and clears stale account/usage snapshots. A late poll from the previous key can no longer overwrite the new key's usage or mark it invalid. A verified save no longer spends an extra usage request or consumes the manual-refresh cooldown.
- **Unverified keys never replace working keys.** Network/timeout verification failures and invalid keys are surfaced as errors without storing the candidate. A failed `/me` refresh clears old scopes, expiry, and workspace instead of showing them as current.
- **Credential sources and removal semantics.** `project-env` and `user-env` sources are labelled correctly and treated as external. All environment/`.env` keys disable the remove action; if removing a stored key reveals a fallback, the Host reports `removed: false` with its source and restarts on that fallback instead of claiming the key was removed. The UI explains that removing a key does not remove the provider or revoke the upstream key, and links to the console.
- **Startup readiness race.** Routes await state load/initialization, and early `persist()` calls wait for state load and ledger reconciliation before writing. Immediate requests can no longer see empty catalogs, clear saved selections, or lose fresh key metadata.
- **Cooldown and failure freshness.** Local manual refresh cooldown uses `refresh-cooldown` with its own localized message; `dialog-open` honors upstream 429/backoff instead of bypassing it; usage/export/catalog cooldowns are tracked independently. `usageFetchedAt` is stamped at response completion, the compact card keeps the last-success age when refresh fails, and transient network/429/5xx failures are no longer presented as a bad key.
- **Plan and status accuracy.** Diagnostics label the plan as a local setting and only call the usage endpoint verified; compact/detail failure copy no longer claims the Host is unreachable when the Host reports an upstream network failure.

### Tests

- 199 tests pass, including new regressions for drifted endpoints, old-key in-flight success/401 responses, unverified/invalid key overwrite refusal, `.env`/fallback removal reporting, startup readiness, response-completion timestamps, dialog-open rate-limit respect, and local cooldown codes.

### Compatibility

- Verified against installed DSH `0.3.0-rc.4`; `engines.dsh` is now `^0.3.0-rc.4` so older builds without the resolved `baseURL` request-header context are refused. Restart DSH fully to load the updated Host code.

## [0.3.4] - 2026-12-14

Adopt OpenCode's event-driven usage refresh rule and remove the 30-second active/idle polling.

### Changed

- **Official refresh timing.** Usage now refreshes after each completed OpenCode Go model execution (1 second debounce after the stream ends), when the agent reaches idle (`agent/status`), when the usage detail dialog opens, and on manual refresh. Concurrent triggers share one in-flight request. The Host no longer polls every 30 seconds while a model stream is running; the per-execution trigger keeps long multi-step turns fresh.
- **Client update trigger.** `UsageCard` uses the slot's `useSessionStatus` hook to detect running → finished transitions and immediately trigger/read the Host refresh; while a session is running it re-reads only the local DSH cache status every 3 seconds, stopping when no session is running. Opening the detail dialog triggers a cached-while-refreshing sync.
- **Optional fallback.** Added a fallback refresh interval (default 5 minutes while the page is visible; 0 disables it for strictly official event-driven behavior). The old active/idle settings remain readable for state compatibility but no longer drive usage polling; the settings form now edits only the fallback interval.
- **Diagnostics.** State and status add a bounded `usageSync` history (trigger, attempt/success time, error code, duration; last 20 entries, no secrets or response body).

### Fixed

- Automatic refreshes after a turn or dialog open bypass the manual refresh cooldown; manual refreshes keep the 5-second cooldown. Event-driven turn-end/fallback refreshes honor an active 429 `retry-after` or transient-failure backoff instead of hammering the endpoint.
- Account/key scope refresh is limited to manual and dialog-open refreshes, so per-turn usage refreshes do not make an extra account request.

### Tests

- Added scheduler tests for event refresh single-flight/manual-cooldown bypass/no leftover timers/retry-after, Host tests for post-stream and dialog-open refresh and usageSync diagnostics, client tests for the finished-session detector and fallback settings. 186 tests pass.

### Compatibility

- DSH `0.3.0-rc.2`; `engines.dsh` remains `^0.3.0-rc.1`. Private/experimental OpenCode APIs are not used; the public `/inference/go/v1/usage` endpoint remains the source of truth.

## [0.3.3] - 2026-12-14

Compatibility verification for DSH `0.3.0-rc.2` and two reliability fixes. No route, provider-schema or state-schema change.

### Fixed

- **Sidebar card disappeared at 80% usage.** The client alert path referenced an undefined `ALERT_THRESHOLDS` constant from `markAlertsSounded` and `dismissAlert`; the resulting `ReferenceError` in the `UsageCard` passive effect unmounted the sidebar slot. The thresholds are now defined once, and alert bookkeeping is isolated so a failure can never take the card down. The alert acknowledgement path is covered by tests.
- **Usage only updated after manual refresh.** `hasCredential` could be locked to false when the `credentials` service was not ready during the plugin's first apply pass; the scheduler and catalog watcher were then never started, while manual refresh still worked. The plugin now declares `credentials` in `inject`, activates the runtime through an idempotent helper, self-heals on status/manual refresh, and reacts to `credentials/reference-updated`.
- **Stale provider reconcile race.** Runtime activation retries provider selection reconciliation after the optional `llm`/`settings` services are available.

### Added

- Status/detail now include additive `scheduler` diagnostics (`started`, `lastPollAt`, `lastSuccessAt`, `nextPollAt`, `inflight`, `authStopped`), and the diagnostics section shows an Auto polling row.
- Host tests for delayed credentials readiness, status self-heal, the credential-update event, and the new scheduler state keys; client tests for alert acknowledgement/dismissal.

### Compatibility

- Verified against DSH `0.3.0-rc.2`; `engines.dsh` remains `^0.3.0-rc.1`, so rc.1 and rc.2 are both accepted. The rc.1→rc.2 upgrade guide only retires the optional CUA bundle, which this plugin does not use.
- A full DSH restart is required for the Host changes; client-only changes reach an open page through client reload/HMR.

## [0.3.2] - 2026-12-14

Key-permission visibility and provider-safety update. No route, credential-handling or state-schema change.

### Added

- **Key status field.** The key section now shows a green `Healthy`, red `Problem`, or neutral `Unknown` state with a concise 11 px reason when the key is not usable. The compact card and the rail tooltip carry the same warning.
- **Model-access detection.** The Host derives `modelAccess` from the official `/me` permission preset and scopes (`models:request`) and exposes it as an additive `account.modelAccess` field in status/detail. Read-only keys are saved for usage tracking but are reported as unable to call models.
- **Provider write guard.** With a read-only key the plugin no longer creates or refreshes the model provider; provider ensure/refresh-models and catalog apply return `model-access-missing` (409). An existing provider is never deleted automatically; the key warning offers a one-click removal.

### Fixed

- A key that can read usage but cannot call models no longer appears fully healthy. Saving such a key returns a specific warning instead of the generic “some setup steps reported warnings”; the detail dialog explains how to create a `Models › Request` key.
- Saving a key now checks `/me` in parallel with the usage endpoint. A failed key-description check is recorded without blocking the save, clears the previous key's workspace/scopes metadata, and leaves model access unknown instead of trusting stale data.

### Compatibility

- Target remains DSH `0.3.0-rc.1` and `engines.dsh` remains `^0.3.0-rc.1`. A full DSH restart is required for the Host changes; client-only status rendering loads on a page refresh.

## [0.3.1] - 2026-12-13

Card and model-catalog interaction update. No route, credential or provider-schema change.

### Changed

- **Card layout.** Removed every ring from the wide card and the detail header; each meter row is now label → full-width progress bar → percentage. The update age, NEW/alert notice and refresh button share one footer row, with the refresh button at the right.
- **NEW reminders are one-time.** Clicking the card notice acknowledges the current NEW group, opens the detail dialog, expands the catalog and hides the compact reminder immediately and persistently. The model catalog keeps its time-windowed `NEW` badge (existing 1–31 day setting, default 7 days).
- **Polling cadence.** Active/idle defaults are now 30 seconds (range 5–600 seconds). The card and detail dialog use the same helper and the same official `usageFetchedAt`; no fixed 15s/30s client intervals remain. Existing saved intervals are not silently rewritten.
- **Folded catalog.** The folded view shows only selected models; closing the detail dialog folds it again. Search in the folded view only searches selected models. Select-all/deselect-all affects only the models currently shown while folded, and all models once expanded.
- **Model/cost cells.** Removed the duplicated raw model id below the display name. The `×N` marker is gone; peak models show the official-style hint under the model name (weekday/time window and peak input/output prices), while the cost column keeps the base price and monthly allowance.
- **Provider model selection on startup.** The Host now reconciles the DSH provider model list with the saved catalog selection when it starts, comparing model ids and writing only when they differ. A restart no longer leaves the model picker showing an older subset than the catalog checkboxes.
- **Desktop state path.** The packaged Desktop host does not export `DSH_PROFILE`/`DSH_PROFILE_DIR`; `resolveStatePath` now also recognizes the profile directory passed on the host command line, so the plugin keeps writing `state-desktop.json` instead of falling back to `state-default.json`.

### Added

- Optional `prefs.newNoticeAck` Host state (model ids, capped at 200) and `ackNewModels` in the existing prefs route; ids are intersected with the official catalog before persistence.
- `settings.usageHint` and `catalog.selectAllFolded` locale copy.

### Security

- The new acknowledgement input is validated against the current catalog, capped, and persisted only in the profile state file; no key, network destination, or credential handling changed.

### Compatibility

- Target remains DSH `0.3.0-rc.1` and `engines.dsh` remains `^0.3.0-rc.1`. A full DSH restart is required for the Host ack/default changes; client-only UI changes load on a page refresh.

## [0.3.0] - 2026-12-13

Compatibility release for DSH `0.3.0-rc.1`. The card, detail dialog, routes, state schema, and provider schema are unchanged; this release repairs the Host-side route admission that DSH 0.3 replaced.

### Fixed

- **Route admission on DSH 0.3.** DSH removed `connection.requestRejection` and now defaults WebServer routes to `auth: 'required'`, passing the admitted Peer to the handler. The plugin's old fail-closed fence therefore answered every authenticated request with 503 `unauthorized`, which the card showed as “page not authorized” / “update failed”. Routes now declare `auth: 'required'` explicitly and the handler requires an owner Peer.
- **State path fallback.** Removed reads of the DSH 0.2 `profileContext.name/home` fields; the state path now resolves from `DSH_PROFILE`, then the basename of `DSH_PROFILE_DIR`, then `default`. Existing state files are untouched.
- **Duplicate loader row diagnosis.** A dsh-market hot mount (`mkt-opencode-go`) can coexist with the profile bundle row until a full DSH restart; the profile row then reports `duplicate exact route`. This is dsh-market's transient mount, not a plugin API failure; a full quit and relaunch clears its `hot-*.yml` input.

### Security

- Every plugin route remains non-anonymous. DSH WebServer and Connection enforce the authenticated session plus Host/Origin/source checks; the plugin additionally rejects a missing or non-owner Peer with 403 `forbidden`, so a non-owner viewer cannot read usage/account data or modify the key.
- No network destination, credential handling, route path, request body, or response schema changed. The key still lives only in DSH's credential store.

### Compatibility

- `package.json` now declares `engines.dsh: "^0.3.0-rc.1"`; older DSH 0.2.x refuses the bundle instead of silently loading routes without the new admission policy.
- Target: DSH `0.3.0-rc.1` Web/Desktop HTTP UI, with the built-in `llm-pi-ai` provider plugin mounted.
- After updating the Host half, fully quit and relaunch DSH (a page reload alone does not reload Host code or clear dsh-market's hot mount).

## [0.2.1] - 2026-12-13

UI refinement of the model catalog, compact card and settings dialog. No network, credential or state-schema changes.

### Changed

- **Merged cost column.** Fee and free information now share one column (`cost`) that defaults to the first position, right after the model name: green `free` badge for free models, otherwise the input/output price, with discount/peak markers and the monthly allowance underneath. The separate badge row after the name is gone; only `NEW` and the official status word stay next to the name.
- **Inline copy control.** The copy-model-id action is a small icon button immediately after the model name (brief check mark on success). The per-model console link and its separate action row were removed.
- **One select toggle.** Select all / Deselect all is a single button whose label reflects the next action.
- **Direct column dragging.** Catalog headers are draggable with a visible grip and a drop indicator that honors the pointer midpoint; the column panel now uses left/right chips for keyboard users instead of up/down rows. The order still persists per profile.
- **Console entry point.** A single "Open console" button now sits in the usage-meters header and opens the fixed official console URL; it is no longer duplicated per model.
- **Card notice.** The new-model/alert notice moved into the compact card's footer, between the update age and the refresh button. The separate bar below the card (and its extra height) is removed; alerts keep priority over new models.
- **Settings layout.** The settings dialog is grouped into "Usage polling" and "New-model detection" blocks with a consistent grid and a short explanation of automatic detection.
- **Diagnostics count.** The model count now reports the official catalog size (`status.catalog.count`) and no longer changes with the user's selection.

### Compatibility

- Catalog column schema: legacy `price` orders migrate to `cost` (first position); an order that already contains `cost` is preserved. State schema stays at version 1.
- Target: DSH `0.2.2-rc.5` Web/Desktop HTTP UI, with the built-in `llm-pi-ai` provider plugin mounted.

## [0.2.0] - 2026-12-13

Model-catalog interaction, new-model detection, usage alerts, key metadata, and a simplified diagnostics panel. The state file stays at schema version 1: every new section is optional and a 0.1 state file upgrades in place.

### Added

- **Model selection in the catalog.** Every row has a checkbox (all selected on first catalog load, Select all / Clear all). The selection is written into the DSH model picker, so only checked models are exposed; an empty selection never rewrites the provider. Persisted per profile over `POST /opencode-go/prefs`.
- **Priority ordering.** Selected models first (A-Z), then unselected new models (A-Z), then the rest (A-Z).
- **New-model detection.** A `CatalogWatcher` checks the official catalog every hour by default (0.1–24 h, switchable, only while a key is configured). `release_date` (with first-sighting fallback) inside a configurable 1–31 day window marks a model `NEW`; newly discovered models stay unselected and appear in a ticker under the card, rotating every 5 s.
- **Threshold alerts.** 80% amber, 90%/100% red in the card and the dialog meters; a persistent notice line above the new-model ticker with one-click dismissal, re-armed by a higher threshold or a new billing window; 1/2/3 synthesized beeps (mutable in settings). Alert watermarks and sound acknowledgements are persisted.
- **Key expiry and scopes.** The Host reads the official `/console/api/v2/me` description (expiry, scopes, workspace) and drops the email, user id, credential id and key prefix; a warning appears when the key expires within 7 days.
- **Compact-card refresh control.** An icon-only circular refresh button in the card's bottom-right corner, as a sibling of the card button (never nested), refreshing usage without opening the dialog.
- **Reorderable catalog columns.** Context, max output, input modalities, reasoning, and price can be dragged or moved with a keyboard-accessible column-order panel; the order persists.
- **Folded catalog by default.** The catalog shows selected ∪ new models until expanded; search still searches the full list.
- **Model row actions.** Copy the model id and open the fixed official console page.
- **Badges next to the model name.** `NEW`, green `free`, the derived discount price (`cost.multipliers` below 1), the official peak multiplier (`×N`), the monthly allowance, and the official status word.
- **Simplified diagnostics.** Official plan + verification state, provider model count, endpoint check with an explicit key-exposure warning, and the three provider repair actions.
- **Wider detail dialog.** 1120 px content width and a taller body; the model table no longer scrolls horizontally.

### Changed

- Catalog normalization now retains `release_date`, `status`, and bounded `cost.multipliers` factors.
- Meter colour thresholds follow the new 80/90/100 escalation.
- The manual-setup fallback panel, the settings-namespace row, and the local-history button were removed from the dialog; the Host `POST /opencode-go/ledger/clear` route remains for compatibility.

### Security

- The `/console/api/v2/me` response is reduced to an allowlist; account email, user id, credential id and key prefix never reach the browser or the state file.
- The preference route intersects submitted model ids with the current catalog and re-writes the provider list only from that intersection; column keys must match a fixed allowlist.
- The catalog watcher runs only after a key is configured; the alert sound is synthesized locally with no asset or network request.

### Compatibility

- Target: DSH `0.2.2-rc.5` Web/Desktop HTTP UI, with the built-in `llm-pi-ai` provider plugin mounted.
- No npm dependencies and no build step; Node.js 22+ for development and tests.
- State schema stays at version 1; a 0.1 state file is upgraded with defaults on load.

### Known limitations

- “Discount” is data-driven from `cost.multipliers`; today the official catalog only publishes a `×2` peak factor, so the discount badge rarely appears.
- The Go usage API exposes aggregate meters only, so per-model figures remain local estimates; the optional export is workspace-wide.
- Browsers may suppress the beep until a user gesture, while the page is closed, or across multiple tabs; the visual notice is authoritative.
- No HTML scraping of the official page, so its “Limited time / Limited regions” notes are not shown.

## [0.1.0] - 2026-12-13

Initial release. A DSH profile bundle that adds OpenCode Go subscription usage and a native OpenCode Go model provider to DeepSeek Harness.

### Added

- **Native provider for `llm-pi-ai`.** Writes one `opencode-go` provider route (`displayName: "OpenCode Go"`, `api: "openai-completions"`, base URL `https://opencode.ai/inference/go/openai/v1`) through DSH's settings service, with the official catalog's chat models, limits, and reasoning efforts. Provider actions: ensure, refresh models, remove.
- **No-login setup dialog.** Manual API key entry, Host-side validation, verification against the official usage endpoint before storing, masked credential status, and a copyable manual setup fallback when DSH's settings service is unavailable.
- **Key safety.** The key is stored only in DSH's credential store under `OPENCODE_GO_API_KEY`; it is never written to the plugin state file, logs, browser, or git, and is sent only to the fixed official `opencode.ai` endpoints.
- **Official usage meters.** Rolling 5-hour, weekly, and monthly limits with the official status, percentage, and reset time, plus plan selection (Go, Go Plus, Go Teams).
- **Local per-model estimate.** Token accounting from DSH model streams (input, output, cache read, cache write, reasoning), priced with official catalog prices and time-based multiplier rules; 30-day per-model summary with 95-day retention, LRU-bounded model count, and a clear-history action.
- **Optional official usage export.** 30-day workspace CSV aggregate filtered to current Go models, fetched only on request and kept in memory.
- **Sidebar card and detail dialog.** Compact card at `sidebar.footer.action` (left sidebar footer, above Settings), a compact rail representation, and a centered detail dialog on `shell.overlay` with meters, per-model table, export panel, settings, and provider/key actions.
- **Activity-aware polling.** 60-second defaults while Go requests are in flight, one confirmation check after activity stops, configurable intervals from 5 seconds to 10 minutes, immediate first check on key save/startup, 5-second manual-refresh cooldown, `retry-after`-aware rate-limit backoff, and automatic-polling stop on auth failures.
- **Request attribution.** Sanitized `x-opencode-session` header derived from the DSH conversation id on each OpenCode model request.
- **Security hardening.** Same-origin routes guarded by DSH's connection fence, exact official URL allowlist, redirect refusal, bounded request bodies and upstream responses, stable error codes without upstream payload leakage, atomic state writes, and no telemetry.
- **Artwork and localization.** Original gauge icon, text-free feature illustration, localized plugin metadata and usage UI in English and Chinese.

### Compatibility

- Target: DSH `0.2.2-rc.5` Web/Desktop HTTP UI, with the built-in `llm-pi-ai` provider plugin mounted.
- No npm dependencies and no build step; Node.js 22+ for development and tests.

### Known limitations

- The Go usage API exposes aggregate meters only, so per-model figures are local estimates; the optional export is workspace-wide.
- Local history covers only this DSH profile and excludes other clients, profiles, and workspace members.
- No threshold notifications, local-data CSV/file export, training/ZDR/region badges, agent usage tool, login/OAuth, or multi-workspace switching in v1.
