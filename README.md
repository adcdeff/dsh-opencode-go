# OpenCode Go for DeepSeek Harness

[中文说明](README.zh.md)

OpenCode Go usage, limits, and a native model provider inside DeepSeek Harness (DSH). It puts your OpenCode Go subscription meters in the sidebar, turns DSH's usage of Go models into a local per-model estimate, and adds an **OpenCode Go** provider to the DSH model picker — with no browser extension, no separate login, and no telemetry.

## What it does

- **Native provider.** Writes one provider route, `opencode-go`, into DSH's built-in `llm-pi-ai` third-party provider settings. Every Go text model from the official catalog appears in DSH's model picker and Models settings under **OpenCode Go**, using OpenCode's official Chat Completions base URL `https://opencode.ai/inference/go/openai/v1`.
- **Official meters.** Shows the three shared OpenCode Go limits — rolling 5-hour, weekly, and monthly. The compact card shows the official percentages; the dialog and the collapsed-rail tooltip add the status and reset time returned by the official usage endpoint.
- **Local per-model estimate.** Records DSH token usage for Go model streams and prices it with the official catalog, including the catalog's time-of-day multiplier rules. The result is an estimate of allowance draw, not a bill.
- **Optional official export.** When your key has Usage › Read, fetches OpenCode's 30-day workspace usage CSV, aggregates it per model, and shows a comparison next to the local ledger.
- **Compact card + detail dialog.** A card in the left sidebar footer (above Settings) with in-card meters (label, full-width bar, percentage) and an icon-only refresh control in its bottom-right corner, collapsing to a ring gauge in the 56 px sidebar rail; clicking it opens a centered dialog with larger meters, the per-model table, a model catalog table, the export panel, plan selection, polling settings, and provider/key actions. The new-model/alert notice lives in the card footer between the update age and the refresh button, without an extra row.
- **Model picker sync.** Every catalog row starts with a checkbox (all selected by default); select-all and deselect-all are one toggle button. In the folded catalog the toggle only affects the models currently shown; expanding first makes it apply to the whole catalog. The selection is written into the DSH model picker, so only checked models are offered there; on startup the Host reconciles the provider model list with the saved selection when they differ, and an empty selection never overwrites the provider. Order is always: selected (A-Z) → new models (A-Z) → the rest (A-Z).
- **New-model detection.** Once a key is configured the plugin checks the official catalog hourly by default (0.1–24 h, switchable). Models released inside the adjustable 1–31 day window get a red `NEW`, stay unselected by default, and appear in the card-footer notice slot; multiple models rotate every 5 seconds. Clicking the notice acknowledges the current NEW group once: the compact reminder will not reappear, while the catalog keeps the time-windowed `NEW` badge until the window ends.
- **Threshold alerts.** When any of the 5-hour/weekly/monthly meters reaches 80% it turns amber; 90% and 100% turn red, in both the card and the dialog. The footer notice shows alerts first (persistent, click to dismiss once; a higher threshold or a new billing window brings it back) and plays 1/2/3 synthesized beeps for 80/90/100 (mutable in settings).
- **Key health, expiry and scopes.** After saving a key the Host reads the official `/console/api/v2/me` expiry, permission preset and scopes (the email and user id are dropped Host-side). The key section shows a green **Healthy**, red **Problem** or neutral **Unknown** status with a short reason; a read-only key can track usage but cannot call models. The dialog also warns when the key expires within 7 days.
- **Model catalog.** An inline copy button next to each model name copies the model id; the raw id is not repeated below the name. Peak-priced models show the official-style peak hint under the name (weekday/time window and peak input/output prices). The merged “Cost / free” column defaults right after the name and shows a green free badge or the base price (with the monthly allowance below). Context, max output, input modalities, reasoning and cost can be reordered by dragging the header or with the left/right chips in the column panel, and the order is persisted. The catalog is folded by default showing only selected models; close the dialog to fold it again. A single “Open console” button sits in the usage-meters header. The detail dialog is wider (1120 px) and no longer needs horizontal scrolling.
- **Bilingual UI.** English and Chinese.
- **Zero dependencies.** No npm dependencies, no build step, no telemetry, no remote fonts, CDNs, or external assets; all artwork ships in this package.

## Preview

![OpenCode Go usage card and detail dialog](docs/preview.svg)

The illustration is a static diagram, not a screenshot.

## Requirements

- DSH `0.3.0-rc.2` (verified) or a compatible `0.3.x` build that serves the Web/Desktop HTTP UI and provides the plugin APIs this bundle uses (client slots, authenticated web-server routes with `auth: 'required'`, credentials, settings, and the `llm-pi-ai` provider hooks). `engines.dsh` remains `^0.3.0-rc.1`, which accepts both rc.1 and rc.2.
- The built-in `llm-pi-ai` third-party provider plugin mounted in the active profile. Without it the plugin reports `provider-missing` instead of guessing a settings namespace.
- DSH's credentials and settings services (part of standard DSH profiles).
- An OpenCode Go, Go Plus, or Go Teams subscription and an OpenCode API key whose permissions include **Models › Request** (the **Models only** preset, or a **Custom** key with Models › Request). A **Read only** key can list models and read usage but cannot call them. The optional export additionally needs Usage › Read (Full access, Read only, or Custom).
- Node.js 22+ only for development and tests; the installed Host runs on DSH's runtime.

## Install

1. Open **Plugins** in DSH.
2. Choose **Add plugin** and select this package directory (`opencode-go`).
3. Confirm the install, and enable the bundle or plugin row if your DSH leaves new bundles disabled.
4. Reload the Web UI if the sidebar card does not appear.

There is nothing to build: the package is plain ESM with no dependencies, so a local directory install works from a fresh checkout. A local directory install links this checkout rather than copying it, so keep the folder in place or reinstall if you move it. Some DSH versions also expose a `dsh plugin` command; its subcommands and flags differ between versions, so prefer the UI action. Installing the package directory through your DSH build's plugin manager is equivalent. After installing or updating the Host half, **fully quit and relaunch DSH** (not only reload the page): Host plugin code and `engines.dsh` are read at startup, and a full restart also clears dsh-market's transient hot-mount file. If a new Host bundle is reported as restart-required, restart DSH.

## First setup

1. Click the OpenCode Go card at the bottom of the left sidebar, above **Settings**.
2. Paste your OpenCode API key into the field and save. The Host verifies the key against the official usage endpoint and reads `/console/api/v2/me` for its model-call permission before storing it in DSH's credential store, so a rejected key is not saved. A read-only key is saved for usage tracking with a warning, and the key status explains that model calls will fail. If OpenCode cannot be reached, the key is stored with a warning and verified again on the next poll. The dialog also links to the OpenCode console for creating or managing keys; click it yourself — the plugin does not open or fetch that page automatically.
3. The plugin fetches the official model catalog and creates the `opencode-go` provider route. Your checked models are written into the provider's model list; if the provider settings service is unavailable the diagnostics section shows a warning and repair buttons.
4. In DSH's model picker, choose the **OpenCode Go** provider and one of its models. The route also appears under Settings → Models → third-party providers.

Model requests themselves are made by DSH through `llm-pi-ai`; the card is the status and setup surface, not a chat client.

## Usage meters

The three windows are shared across OpenCode clients and workspace members, so they can move while DSH is idle:

| Meter | Window | Official meaning |
| --- | --- | --- |
| Rolling 5-hour | moving 5-hour window | 20% of the monthly allowance |
| Weekly | rolling week, resets Monday 00:00 UTC | 50% of the monthly allowance |
| Monthly | your billing cycle | the monthly allowance |

The plugin shows the official percentage and reset time as returned by the API. It does not derive a "remaining budget" number of its own, and it does not show per-model actual usage from the usage API, because that API only exposes aggregate percentages.

Plan prices published by OpenCode: Go $10/month, Go Plus $40/month, Go Teams $20/member/month. Select the matching plan in the dialog so plan-specific catalog values are used.

## Data sources and what each number means

| Source | Endpoint | What the plugin uses it for | Caveats |
| --- | --- | --- | --- |
| Official meters | `GET https://opencode.ai/inference/go/v1/usage` | Rolling/weekly/monthly `{ status, percent, resetsAt }` | Aggregate only; requires a key; shared workspace-wide |
| Official catalog | `GET https://opencode.ai/inference/go/v1/models` | Model ids, limits, capabilities, prices, per-plan `go.monthly_usage`, `go.training`, `go.zdr`, `go.limited_regions`, `release_date`/`status`, `cost.multipliers` | Public, but workspace-scoped when sent with a key; values can change |
| Official key info | `GET https://opencode.ai/console/api/v2/me` | Key expiry, permission preset, `scopes`, workspace name; model access is derived from these fields | Requires a key; the Host drops the email, user id, credential id and key prefix from the response |
| Local ledger | no network | Per-model tokens from DSH model streams, priced with catalog prices and time-based multipliers | This DSH profile only; excludes other clients and members; estimate only |
| Official export (optional) | `GET https://opencode.ai/console/api/v2/usage/export?range=30d` | 30-day workspace CSV, aggregated per model for comparison | Needs Usage › Read; workspace-wide, may include other clients/members; fetched only on request |

**Official vs. local.** The Go usage API exposes only the three aggregate meters. Your per-model table is therefore a *local estimate*: token counts recorded from completed DSH model streams (input, output, cache read, cache write, reasoning) multiplied by the prices in the official catalog, with the catalog's time-based multiplier rules applied at the time of the request. It is useful for seeing which model is drawing your allowance, but it is not a statement from OpenCode and can differ from the official percentages. The dialog shows 30-day per-model totals; the Host keeps up to 95 days of UTC daily buckets and can clear them from the dialog.

**Local, not workspace-wide.** The plugin's ledger only sees requests that go through this DSH profile. Usage from the OpenCode app, other clients, other DSH profiles on the same machine, or other workspace members is invisible to it. That is exactly why the official meters are still the authority.

**The optional official export.** The only official per-model view is the workspace export, and it is workspace-wide rather than DSH-only. The plugin requests it only when you ask, in the fixed 30-day range, filters rows to the models in the current Go catalog, and keeps the aggregated result in Host memory for the dialog; it is not written to the plugin state file.

## Refresh behavior

- **Official event-driven rule.** Usage refreshes when an OpenCode Go model execution finishes (a one-second debounce after the stream ends), when the DSH agent becomes idle, when the usage detail dialog opens, and when you refresh manually. It no longer polls every 30 seconds while a model stream is running. The per-execution trigger keeps long multi-step turns fresh instead of waiting for the whole agent turn to end.
- Execution-end, turn-end and dialog-open triggers are coalesced: concurrent triggers share one in-flight request, and a failed automatic refresh keeps the last good snapshot. The client watches DSH's `useSessionStatus` table; while any session is running it re-reads only the local DSH status every 3 seconds (no OpenCode request), and as soon as a running session finishes it triggers/reads a Host refresh. The Host refreshes the official endpoint after the stream end; the client's timer only reads the resulting cache.
- Opening the dialog refreshes the official meters and the key expiry/scope block. The Host also listens to `agent/status` idle as a backstop when the page is not visible.
- **Optional fallback.** A low-frequency consistency check covers usage spent by other clients sharing the Go workspace (for example the OpenCode CLI). Default: every 5 minutes while the page is visible; set it to 0 to turn it off and use strictly the official event triggers. It is not the primary refresh mechanism.
- An immediate check also runs when a key is saved and when DSH starts with a key configured. Manual refresh is rate-limited to one action every 5 seconds.
- Failure handling: automatic 401/403 and 429 failures retain the last snapshot and respect the scheduler's backoff/`retry-after`; manual refresh remains available to recover. The diagnostics `usageSync` block records the last trigger, result and duration (bounded recent history; no key or response body).
- Refreshes run only while the DSH Host is running.
- **Catalog auto-detection runs only after a key is configured**, hourly by default (adjustable to 0.1–24 h, or off, in the dialog). It only requests the official catalog and never touches usage. Each check records first-sighting timestamps (model id and time only) so a model without an official `release_date` can still be classified.
- The client no longer polls the Host on the old active/idle cadence. The displayed “updated” age is the official snapshot time (`usageFetchedAt`), not the local re-read time.

## Settings

| Setting | Default | Values | Effect |
| --- | --- | --- | --- |
| Plan | Go | Go, Go Plus, Go Teams | Which `go.monthly_usage` allowance the per-model table reads from the catalog (the official API has no plan field, so this stays manual) |
| Fallback refresh interval | 5 min | 0 (off) or 1 – 60 min | Optional low-frequency check while the page is visible; 0 = strictly event-driven |
| Auto-detect new models | on | on/off | Whether the official catalog is checked periodically after a key is configured |
| Check interval | 1 h | 0.1 – 24 h | Catalog auto-check cadence |
| New-model window | 7 d | 1 – 31 d | Official `release_date` inside this window gets the `NEW` badge |
| Alert sound | on | on/off | 1/2/3 beeps at the 80/90/100 thresholds |

Settings, the cached catalog and usage snapshot, selection/column-order preferences, NEW-notice acknowledgements, the key-info cache, alert acknowledgements and the local ledger live under `$DSH_HOME/opencode-go/`, one state file per DSH profile (`$DSH_HOME` defaults to `~/.dsh`). The API key is **not** stored there.

The same dialog also lets you re-save or clear the key, refresh usage or the model catalog, check models and sync them to the DSH model picker, reorder columns, create/refresh/remove the provider route, and fetch the official export.

## Security

- The API key is stored only in DSH's credential store, under the reference `OPENCODE_GO_API_KEY`. It is never returned to the browser, written to the plugin state file or logs, or included in git.
- The Host resolves the key at request time and sends it only to the fixed official `https://opencode.ai` endpoints. Redirects are refused, URLs come from an exact allowlist, and no setting, environment variable, or request parameter can change the host.
- Plugin routes declare DSH's `auth: 'required'` admission and additionally accept only the profile owner's Peer; DSH WebServer and Connection enforce the authenticated session plus Host/Origin/source checks, and non-owner viewers receive 403. Bodies are JSON-only and capped at 16 KiB; errors use stable codes and never echo upstream bodies or headers. Preference, NEW-ack and alert data additionally intersect model ids with the catalog and allowlist column keys.
- The official `/console/api/v2/me` response's **email, user id, credential id and key prefix are dropped Host-side**; only the expiry, scopes and workspace name reach the browser or the state file. The masked key hint the dialog shows comes from DSH's own credential store, not from this response.
- Alert beeps are synthesized with Web Audio (no audio file, no network request); multiple tabs each beep, and browsers may require one user interaction before audio is allowed — a platform limit.
- No telemetry, analytics, remote fonts, CDNs, or external assets.
- Each OpenCode model request is tagged with a sanitized `x-opencode-session` header derived from the DSH conversation id, matching OpenCode's client guidance.
- **Same-OS-user caveat:** DSH's credential store protects the key against other users only as far as the operating-system account does. Any process running as your OS user can read DSH credentials; use separate OS accounts for stronger isolation.
- **Provider endpoint warning:** after creation the provider row belongs to DSH. If its base URL is edited away from `https://opencode.ai/inference/go/openai/v1`, the plugin reports the endpoint as unofficial. DSH will then send the credential to whatever endpoint was entered, outside this plugin's guarantees.

See [SECURITY.md](SECURITY.md) for the full threat model.

## Troubleshooting

| Symptom | Meaning | What to do |
| --- | --- | --- |
| 401, "OpenCode rejected the API key" | The key is wrong, truncated, or revoked. A rejected key is not stored. | Paste the key again from the OpenCode console; make sure the whole value is copied without surrounding whitespace or quotes. |
| 403 on the usage meter, "subscription required" | The key has no Go usage access: no active Go/Go Plus/Go Teams subscription, a key from a different account, or a workspace that restricts usage visibility. | Check the subscription and workspace permissions in OpenCode. |
| 403 "This API key can't call models" | The key is read-only or otherwise lacks Models › Request. The usage card can still look healthy. | Create a key with Models › Request (or a Custom key with Models › Request + Usage › Read) and save it again; the key status turns green. |
| Sidebar card disappears after usage reaches 80% | The client alert effect threw `ALERT_THRESHOLDS is not defined` (fixed in 0.3.3). | Update the plugin and reload the page; the alert is acknowledged and the card stays visible. |
| Usage only updates after manual refresh | The Host startup credentials race left the automatic scheduler stopped (fixed in 0.3.3). | Update and fully restart DSH; the diagnostics Auto polling row should say Running. |
| 403 while fetching the optional export | The key lacks Usage › Read. | Create or authorize a key with Usage › Read (Full access, Read only, or Custom), or leave the export unused. |
| 403 due to region or workspace privacy policy | A limited region or workspace privacy setting rejects the request. | Check the model's `limited_regions` value and your workspace policy in OpenCode. |
| 429 rate limit | OpenCode's rate limit was reached. | The plugin backs off and retries on schedule; avoid repeated manual refreshes. |
| `provider-missing` | The built-in `llm-pi-ai` provider plugin is not mounted in this profile. | Enable it in the DSH profile and restart after changing bundles. |
| `settings-conflict` | A concurrent Settings → Models edit won a race. | The plugin retries once; reload the settings page and repeat if needed. |
| `provider-unwritable` / `settings-unavailable` | DSH's settings service is unavailable or read-only in this profile. | Check the DSH version and profile composition; use the manual provider values shown in the dialog as a fallback. |
| The card says “page not authorized” / “update failed” | The Host half is an older build that still calls DSH 0.2's removed `connection.requestRejection`; every request is answered 503 `unauthorized`. | Update to plugin 0.3.0 and fully restart DSH. |
| The plugin row reports `duplicate exact route "/opencode-go/status"` | A dsh-market hot mount (`mkt-opencode-go`) and the profile bundle row both load the plugin after a market toggle. | Fully quit and relaunch DSH; dsh-market clears its transient `hot-*.yml` input at startup. |
| The card never loads or says the page cannot reach the Host | The plugin routes are not reachable from the page. | Check that the DSH Host is running, use the same origin (not a copied page or a proxy host), allow cookies, and reload. A reverse proxy must forward cookies and Host/Origin headers. |
| Usage stays stale | No key, DSH restarted, or automatic polling stopped after an auth failure. | Save the key again, press manual refresh, or check the key status. |
| A model answers oddly or tool calls fail | That model's compatibility with DSH's adapter and OpenCode's Chat Completions translation varies. | Try another Go model, check the capabilities column in the detail table, and update DSH. |

## Uninstall and cleanup

1. In the detail dialog, remove the provider route. This removes only `providers.opencode-go`; other providers and their keys are untouched.
2. Remove the stored key: clear it in the dialog, or delete the `OPENCODE_GO_API_KEY` credential in DSH's credential settings. Clearing the key stops polling and clears the cached usage snapshot.
3. Remove the plugin/bundle in **Plugins**.
4. Optional: delete `$DSH_HOME/opencode-go/` to erase the plugin's settings, cached catalog, and local usage history. Removing the bundle does not delete this directory, and it does not delete the credential — remove both explicitly if you want a full cleanup.
5. Reload or restart the profile if the provider still appears in the model picker.

Uninstalling does not cancel your OpenCode subscription and does not remove any usage recorded by OpenCode itself.

## Development

No dependencies and no build step. Node.js 22+:

```sh
npm run check          # node --check on runtime modules, parse JSON files
npm run check:secrets  # conservative key/token scan
npm test               # node --test test/*.test.js test/core/*.test.js
```

Direct commands without npm:

```sh
node --test
node --check index.js
node scripts/check-syntax.js
node scripts/check-secrets.js
```

`index.js` is the Host plugin, `client.js` is the single browser module (no bundler), and `lib/` contains dependency-free ESM helpers. CI runs the same checks on Node 22 and 24.

## Compatibility and limitations

- Compatibility target: DSH `0.3.0-rc.2` with the Web/Desktop HTTP UI (rc.1 remains accepted by `engines.dsh`). DSH's client slots, web-server admission, credentials service, and settings API can change between releases; after a DSH upgrade, check the install result and fully restart DSH.
- Requires the HTTP UI. The Host routes and provider configuration still work without the card, but there is no TUI or headless card.
- Model catalog, prices, per-plan limits, and usage statuses are owned by OpenCode and can change without notice. The plugin validates what it reads and reports unavailable data instead of guessing.
- The Go usage API is aggregate-only. Per-model numbers are local estimates, and the optional export is workspace-wide.
- Local history covers only this DSH profile's Go requests. It excludes other clients, other DSH profiles, workspace members, and requests made outside DSH.
- New-model classification prefers the official `release_date` and falls back to the local first-sighting time; the first install never marks existing models as `NEW`. The “Limited time / Limited regions” notes only exist in the official HTML page and are not fetched (no HTML parsing), so they are not shown.
- Alert beeps are synthesized with Web Audio; browsers may require a prior user interaction, nothing beeps while the page is closed, and multiple tabs beep independently. Alerts are persistent until clicked once, and re-arm on a higher threshold or a new billing window.
- “Discount” follows the official `cost.multipliers`: a below-1 factor shows a discounted price, and today's catalog only publishes a `×2` peak factor for two DeepSeek models, so the visible badge is the peak marker rather than a discount.
- The detail dialog needs no horizontal scrolling at desktop width; at phone widths (<768 px) tables fall back to horizontal scrolling so the right-hand columns are not clipped.
- v1 does not include a file/CSV download of local data, training/ZDR/region badges, an agent tool for querying usage, login/OAuth, multi-workspace switching, or automatic plan detection (the official API has no plan field, so the plan stays manual).
- Model behavior (tool calling, streaming, image input) depends on OpenCode's Chat Completions translation and DSH's adapter; a model can still fail or behave differently than in the OpenCode app.
- Network access to `opencode.ai` is required for fresh meters, the catalog, and the export. Without it, cached data is shown with an error state.
- No live model calls or visual UI verification are claimed by this document: it describes implemented behavior. Test against your own subscription and DSH install.

## License

MIT. See [LICENSE](LICENSE).
