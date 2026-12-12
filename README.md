# OpenCode Go for DeepSeek Harness

[中文说明](README.zh.md)

OpenCode Go usage, limits, and a native model provider inside DeepSeek Harness (DSH). It puts your OpenCode Go subscription meters in the sidebar, turns DSH's usage of Go models into a local per-model estimate, and adds an **OpenCode Go** provider to the DSH model picker — with no browser extension, no separate login, and no telemetry.

## What it does

- **Native provider.** Writes one provider route, `opencode-go`, into DSH's built-in `llm-pi-ai` third-party provider settings. Every Go text model from the official catalog appears in DSH's model picker and Models settings under **OpenCode Go**, using OpenCode's official Chat Completions base URL `https://opencode.ai/inference/go/openai/v1`.
- **Official meters.** Shows the three shared OpenCode Go limits — rolling 5-hour, weekly, and monthly. The compact card shows the official percentages; the dialog and the collapsed-rail tooltip add the status and reset time returned by the official usage endpoint.
- **Local per-model estimate.** Records DSH token usage for Go model streams and prices it with the official catalog, including the catalog's time-of-day multiplier rules. The result is an estimate of allowance draw, not a bill.
- **Optional official export.** When your key has Usage › Read, fetches OpenCode's 30-day workspace usage CSV, aggregates it per model, and shows a comparison next to the local ledger.
- **Compact card + detail dialog.** A card in the left sidebar footer (above Settings) with in-card meters, collapsing to a ring gauge in the 56 px sidebar rail; clicking it opens a centered dialog with larger meters, the per-model table, a model catalog table, the export panel, plan selection, polling settings, and provider/key actions.
- **Bilingual UI.** English and Chinese.
- **Zero dependencies.** No npm dependencies, no build step, no telemetry, no remote fonts, CDNs, or external assets; all artwork ships in this package.

## Preview

![OpenCode Go usage card and detail dialog](docs/preview.svg)

The illustration is a static diagram, not a screenshot.

## Requirements

- DSH `0.2.2-rc.5` or a compatible build that serves the Web/Desktop HTTP UI and provides the plugin APIs this bundle uses (client slots, web-server routes, credentials, settings, and the `llm-pi-ai` provider hooks).
- The built-in `llm-pi-ai` third-party provider plugin mounted in the active profile. Without it the plugin reports `provider-missing` instead of guessing a settings namespace.
- DSH's credentials and settings services (part of standard DSH profiles).
- An OpenCode Go, Go Plus, or Go Teams subscription and an OpenCode API key with Go inference access. The optional export additionally needs a key with Usage › Read (Full access, Read only, or Custom).
- Node.js 22+ only for development and tests; the installed Host runs on DSH's runtime.

## Install

1. Open **Plugins** in DSH.
2. Choose **Add plugin** and select this package directory (`opencode-go`).
3. Confirm the install, and enable the bundle or plugin row if your DSH leaves new bundles disabled.
4. Reload the Web UI if the sidebar card does not appear.

There is nothing to build: the package is plain ESM with no dependencies, so a local directory install works from a fresh checkout. A local directory install links this checkout rather than copying it, so keep the folder in place or reinstall if you move it. Some DSH versions also expose a `dsh plugin` command; its subcommands and flags differ between versions, so prefer the UI action. Installing the package directory through your DSH build's plugin manager is equivalent. After installing or updating the Host half, reload the Web page once; restart DSH if a new Host bundle is reported as restart-required.

## First setup

1. Click the OpenCode Go card at the bottom of the left sidebar, above **Settings**.
2. Paste your OpenCode API key into the field and save. The Host verifies the key against the official usage endpoint before storing it in DSH's credential store, so a rejected key is not saved. If OpenCode cannot be reached, the key is stored with a warning and verified again on the next poll. The dialog also links to the OpenCode console for creating or managing keys; click it yourself — the plugin does not open or fetch that page automatically.
3. The plugin fetches the official model catalog and creates the `opencode-go` provider route. If the provider settings service is unavailable, the dialog shows the manual values you can enter in Settings → Models.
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
| Official catalog | `GET https://opencode.ai/inference/go/v1/models` | Model ids, limits, capabilities, prices, per-plan `go.monthly_usage`, `go.training`, `go.zdr`, `go.limited_regions` | Public, but workspace-scoped when sent with a key; values can change |
| Local ledger | no network | Per-model tokens from DSH model streams, priced with catalog prices and time-based multipliers | This DSH profile only; excludes other clients and members; estimate only |
| Official export (optional) | `GET https://opencode.ai/console/api/v2/usage/export?range=30d` | 30-day workspace CSV, aggregated per model for comparison | Needs Usage › Read; workspace-wide, may include other clients/members; fetched only on request |

**Official vs. local.** The Go usage API exposes only the three aggregate meters. Your per-model table is therefore a *local estimate*: token counts recorded from completed DSH model streams (input, output, cache read, cache write, reasoning) multiplied by the prices in the official catalog, with the catalog's time-based multiplier rules applied at the time of the request. It is useful for seeing which model is drawing your allowance, but it is not a statement from OpenCode and can differ from the official percentages. The dialog shows 30-day per-model totals; the Host keeps up to 95 days of UTC daily buckets and can clear them from the dialog.

**Local, not workspace-wide.** The plugin's ledger only sees requests that go through this DSH profile. Usage from the OpenCode app, other clients, other DSH profiles on the same machine, or other workspace members is invisible to it. That is exactly why the official meters are still the authority.

**The optional official export.** The only official per-model view is the workspace export, and it is workspace-wide rather than DSH-only. The plugin requests it only when you ask, in the fixed 30-day range, filters rows to the models in the current Go catalog, and keeps the aggregated result in Host memory for the dialog; it is not written to the plugin state file.

## Polling behavior

- While at least one OpenCode Go model request is streaming, the plugin checks the official usage endpoint every 60 seconds by default.
- When the last stream ends, it runs one confirmation check after the idle interval (60 seconds by default) and then stops automatic polling. It does not poll continuously in the background.
- Both intervals are configurable in the detail dialog from 5 seconds to 10 minutes.
- Polling also starts with an immediate check when a key is saved and when DSH starts with a key configured.
- Manual refresh is rate-limited to one action every 5 seconds.
- Failure handling: 401/403 stops automatic polling until the key changes; 429 honors OpenCode's `retry-after` (5 seconds to 10 minutes); transient network/5xx errors back off from 5 seconds to a 5-minute cap; manual refresh remains available.
- Polling runs only while the DSH Host is running.
- Independently, the card re-reads the Host's cached status every 15 seconds; the dialog also fetches its detail snapshot when opened and every 30 seconds. Those are same-origin requests to DSH; they do not call OpenCode or change the official polling schedule. The displayed “updated” age is the official snapshot time (`usageFetchedAt`), not the local re-read time.

## Settings

| Setting | Default | Values | Effect |
| --- | --- | --- | --- |
| Plan | Go | Go, Go Plus, Go Teams | Which `go.monthly_usage` allowance the per-model table reads from the catalog |
| Active poll interval | 60 s | 5 s – 10 min | Usage poll interval while a Go request is in flight |
| Idle confirmation interval | 60 s | 5 s – 10 min | The single confirmation check after activity stops |

Settings, the cached catalog and usage snapshot, and the local ledger live under `$DSH_HOME/opencode-go/`, one state file per DSH profile (`$DSH_HOME` defaults to `~/.dsh`). The API key is **not** stored there.

The same dialog also lets you re-save or clear the key, refresh usage or the model catalog, create/refresh/remove the provider route, clear local history, and fetch the official export.

## Security

- The API key is stored only in DSH's credential store, under the reference `OPENCODE_GO_API_KEY`. It is never returned to the browser, written to the plugin state file or logs, or included in git.
- The Host resolves the key at request time and sends it only to the fixed official `https://opencode.ai` endpoints. Redirects are refused, URLs come from an exact allowlist, and no setting, environment variable, or request parameter can change the host.
- Plugin routes are same-origin and guarded by DSH's connection fence (session cookie plus Host/Origin checks); bodies are JSON-only and capped at 16 KiB; errors use stable codes and never echo upstream bodies or headers.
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
| 403 while fetching the optional export | The key lacks Usage › Read. | Create or authorize a key with Usage › Read (Full access, Read only, or Custom), or leave the export unused. |
| 403 due to region or workspace privacy policy | A limited region or workspace privacy setting rejects the request. | Check the model's `limited_regions` value and your workspace policy in OpenCode. |
| 429 rate limit | OpenCode's rate limit was reached. | The plugin backs off and retries on schedule; avoid repeated manual refreshes. |
| `provider-missing` | The built-in `llm-pi-ai` provider plugin is not mounted in this profile. | Enable it in the DSH profile and restart after changing bundles. |
| `settings-conflict` | A concurrent Settings → Models edit won a race. | The plugin retries once; reload the settings page and repeat if needed. |
| `provider-unwritable` / `settings-unavailable` | DSH's settings service is unavailable or read-only in this profile. | Check the DSH version and profile composition; use the manual provider values shown in the dialog as a fallback. |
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

- Compatibility target: DSH `0.2.2-rc.5` with the Web/Desktop HTTP UI. DSH's client slots, credentials service, and settings API can change between releases; after a DSH upgrade, check the install result and reload the page.
- Requires the HTTP UI. The Host routes and provider configuration still work without the card, but there is no TUI or headless card.
- Model catalog, prices, per-plan limits, and usage statuses are owned by OpenCode and can change without notice. The plugin validates what it reads and reports unavailable data instead of guessing.
- The Go usage API is aggregate-only. Per-model numbers are local estimates, and the optional export is workspace-wide.
- Local history covers only this DSH profile's Go requests. It excludes other clients, other DSH profiles, workspace members, and requests made outside DSH.
- v1 does not include threshold notifications, a file/CSV download of local data, training/ZDR/region badges, an agent tool for querying usage, login/OAuth, or multi-workspace switching.
- Model behavior (tool calling, streaming, image input) depends on OpenCode's Chat Completions translation and DSH's adapter; a model can still fail or behave differently than in the OpenCode app.
- Network access to `opencode.ai` is required for fresh meters, the catalog, and the export. Without it, cached data is shown with an error state.
- No live model calls or visual UI verification are claimed by this document: it describes implemented behavior. Test against your own subscription and DSH install.

## License

MIT. See [LICENSE](LICENSE).
