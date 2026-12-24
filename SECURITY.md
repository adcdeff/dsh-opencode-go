# Security model

This document describes the security properties of `dsh-opencode-go` as implemented for DSH `0.4.0-alpha.1` (Web/Desktop HTTP UI). It covers what the plugin protects, how the OpenCode API key moves through the system, and what remains outside its control.

## Supported versions

| Component | Supported |
| --- | --- |
| `dsh-opencode-go` | 0.4.x |
| DeepSeek Harness | `0.4.0-alpha.1` is the compatibility floor and verified version; other 0.4.x builds are checked by `engines.dsh`, and 0.3.x and older are refused |
| Node.js | 22+ (development and tests; the Host runs on DSH's runtime) |

Security fixes land in the latest 0.4.x release. There is no LTS branch for older versions.

## Scope and threat model

Assets in scope:

1. The user's OpenCode API key, which grants Go inference and possibly workspace usage read access.
2. The local usage ledger (per-model token counts and estimated allowance) and the cached catalog/usage snapshots.
3. The optional official workspace usage export, which is workspace-wide data and may aggregate other members' activity.
4. The redacted credential description (expiry, scopes, workspace name). The official response also contains the account email, user id, credential id and key prefix; the plugin's allowlist drops all four before anything is stored or sent to the browser.

Adversaries considered:

- A page from another origin trying to call the plugin's data routes or extract the key from the browser. This is mitigated by DSH WebServer's `auth: 'required'` admission, Connection's source checks, and the plugin's owner-Peer gate; the plugin adds no CORS headers and returns no key material.
- A malicious, compromised, or buggy `opencode.ai` response, a hostile redirect, or an oversized response. Upstream payloads are treated as untrusted and strictly validated and bounded.
- Another process running as the same operating system user. This is **out of scope** by design; see the same-user caveat.
- Accidental disclosure through logs, state files, browser storage, git, or the UI. The key is kept only in DSH's credential store or a user-supplied environment/`.env` fallback and is never copied elsewhere.

Out of scope: operating-system or administrator compromise, DSH itself (including separate Models-page discovery probes), OpenCode's servers and billing, browser extensions with page access, and other plugins that read the same credential reference without going through this plugin's route guard.

Trust assumptions: DSH's Host process, its credentials service, and its settings service are trusted; DSH's WebServer enforces the `auth: 'required'` route policy and Connection supplies the authenticated Peer plus Host/Origin/source checks before plugin handlers run; TLS to `opencode.ai` relies on the runtime's normal certificate validation; the OS user account is trusted relative to other users.

## Key lifecycle

1. **Input.** The user pastes the key into the plugin's dialog. The browser sends it as a JSON body to the plugin's same-origin `POST /opencode-go/key` route. The key is not placed in a URL, query string, or fragment, and the dialog never receives it back from the Host.
2. **Validation in the Host.** The route accepts only a trimmed printable-ASCII string of 8–512 characters, rejects environment-style `NAME=value` strings and quoted values, and returns a generic `bad-request` on failure. The candidate is not logged or echoed.
3. **Verification before storage.** The Host calls the official usage endpoint and `/console/api/v2/me` with the candidate key in parallel. Usage `401` is rejected as invalid, `403` as no Go access, `429` as rate-limited, and network/timeout or upstream failures are surfaced as errors; none of those store or replace a key. The account response supplies the permission preset and scopes used to decide whether the key may call models. A read-only key is stored for usage tracking with a `model-access-missing` warning and never causes a provider write; an account-check failure is recorded without blocking the save and leaves model access unknown. Before storing, an existing `opencode-go` provider row whose endpoint is not the official URL causes the save to be refused.
4. **Storage.** The verified key is written to DSH's credential store under the constant reference `OPENCODE_GO_API_KEY` via the `credentials` service. The plugin reads it back only in the Host, at request time, through `credentials.resolve`.
5. **Model requests.** The `opencode-go` provider row created for DSH's `llm-pi-ai` adapter stores this credential reference, not the key. DSH's provider adapter resolves the credential and attaches it to model requests sent to the row's base URL. The plugin writes the fixed official Chat Completions base URL `https://opencode.ai/inference/go/openai/v1`, refuses provider writes against an existing non-official endpoint, and installs an `llm-pi-ai/request-headers` guard that throws before inference dispatch whenever the resolved `baseURL` for the `opencode-go` route is not exactly the official URL. Editing the provider row therefore blocks model calls instead of sending the key elsewhere. Plugin control-plane calls remain restricted to the fixed `opencode.ai` allowlist.
6. **Credential description.** On every save (alongside usage verification), on a manual usage refresh, on a detail-open refresh, and once at startup when the cached description is older than six hours (or the cached key is read-only, so an externally replaced key is re-checked), the Host reads `GET https://opencode.ai/console/api/v2/me` with the same key to display its expiry, permission preset and scopes, and to derive the model-access flag. Only the allowlisted fields survive; the email, user id, credential id and key prefix are discarded in `lib/account.js`. A failed account refresh discards the previously displayed scopes, expiry and workspace instead of leaving them looking current.
7. **Replacement and removal.** Saving a verified new key stops the scheduler, aborts in-flight requests, bumps the credential epoch and resets failure/backoff/cooldown state before persisting the new snapshot, so a late response from the previous key cannot overwrite the new key's usage or stop its polling. External credential-reference changes perform the same invalidate-then-clear/restart path. Clearing a stored key calls `credentials.unset`, invalidates in-flight work, stops polling and the catalog watcher, and drops the cached usage snapshot, the cached credential description, the in-memory export and any alert acknowledgements. Environment, project-`.env` and `$DSH_HOME/.env` sources are labelled as external and cannot be removed through the plugin; if removing the stored value reveals such a fallback, the Host restarts on the fallback and reports `removed: false` with its source instead of claiming the key was removed. Clearing does not remove the DSH provider entry or revoke the upstream key; the UI points to the console for revocation. The plugin does not delete the credential when the bundle itself is removed; remove the key explicitly.

A read-only key is never written into the provider route by the save path. An existing provider row is left untouched (the Models page owns it) and the dialog offers an explicit removal action; provider ensure/refresh-models and catalog apply return `model-access-missing` until the stored key can call models.

The plugin never writes the key, any bearer token, or the Authorization header to its state file, logs, client, or git, and the key is redacted from every error path (errors carry only stable machine codes and fixed messages).

## Route protection

The plugin registers exact routes on DSH's web server:

- `GET /opencode-go/status`, `GET /opencode-go/detail`
- `POST /opencode-go/key`, `POST /opencode-go/settings`, `POST /opencode-go/prefs`, `POST /opencode-go/alerts`, `POST /opencode-go/refresh`, `POST /opencode-go/provider`, `POST /opencode-go/export`, `POST /opencode-go/ledger/clear`

Every route is registered with `auth: 'required'`. DSH WebServer resolves that policy before dispatch: it requires a live Peer, and Connection supplies the authenticated session plus Host/Origin/source checks. The admitted Peer is then passed to the plugin handler, which accepts only `peer.principal.kind === 'owner'`; a missing or non-owner Peer is answered with 403 `forbidden` and never reaches plugin logic. If no authorization decision is available (for example the authentication provider is not mounted), the route answers 503 instead of allowing the request. Route registration is scoped to the plugin's lifecycle and disposed with it. After authentication and method checks, handlers await the asynchronous state-load/initialization promise, so an early request can never read pre-load defaults or overwrite loaded preferences and snapshots.

Additional hardening: methods are checked exactly; bodies must be `application/json`, are capped at 16 KiB, and are parsed as plain objects only; responses set `cache-control: no-store` and `x-content-type-options: nosniff`; errors carry only stable codes (internal service text and upstream bodies are never forwarded to the browser). The plugin adds no CORS headers and does not expose routes outside the DSH origin. The preference route intersects every submitted model id with the current catalog before writing it and re-writes the provider list only from that intersection, so a page cannot inject an arbitrary model route; column keys must be members of a fixed allowlist; the alert route accepts only the three meter names and persists nothing else.

## Official URL allowlist

The only network destinations are the frozen constants:

1. `https://opencode.ai/inference/go/v1/models`
2. `https://opencode.ai/inference/go/v1/usage`
3. `https://opencode.ai/console/api/v2/usage/export?range=30d`
4. `https://opencode.ai/console/api/v2/me`

`lib/fetch.js` rejects any other URL before the request is made. There is no configuration field, environment variable, or request parameter that can change these hosts. Every request uses `redirect: 'error'` so a redirect can never replay the key to another host, a fixed `user-agent: dsh-opencode-go/<version>`, a 15-second timeout, a content-length pre-check, and a streamed response cap (2 MiB for JSON, 5 MiB for the CSV export). Rate-limit `retry-after` hints are bounded to 10 minutes. The Authorization header is composed only from the explicit token argument; a caller-provided `authorization` header is ignored.

**Provider endpoint enforcement.** After creation, the provider row belongs to DSH Settings → Models and remains user-editable. The plugin detects drift (`endpointOfficial: false`), shows an error banner before key entry and at the top of the detail dialog, refuses save-key before storage, refuses `ensureProvider`/model refreshes against the drifted row, and rejects `opencode-go` inference in `llm-pi-ai/request-headers` before dispatch whenever the resolved endpoint differs from `https://opencode.ai/inference/go/openai/v1`. A user can still repair or remove the row in DSH Models or through provider diagnostics. Separate DSH model-discovery probes from the Models page and other plugins that read the same credential reference are outside this hook; the plugin does not claim control over them.

## Secret handling outside the Host

- **Client:** receives only the `configured` flag, credential source, DSH's masked preview, plan, meters, catalog models, ledger summary, in-memory export summary, the redacted credential description (expiry, permission preset, scopes, workspace name, derived model access), model-selection preferences and usage alerts. The green/red key-health state is derived in the browser from those redacted fields. It never receives the full key, a bearer token, the account email/user id/key prefix, or raw upstream payloads; setup copy says explicitly that the page shows only a masked preview.
- **Logs:** plugin warnings carry a context string and a stable error code only. No key, Authorization header, request body, response body, or credential-bearing URL is logged.
- **State file:** contains settings, client preferences (including NEW-notice acknowledgements), the cached catalog (plus first-sighting timestamps), the last usage snapshot, the local ledger, the redacted credential description and alert acknowledgement watermarks — no credential fields are accepted by the state normalizer. Writes are atomic (same-directory temp file plus rename), a corrupt or oversized file is quarantined to `*.corrupt-<timestamp>` and replaced with defaults, and the file is written with mode `0600` on POSIX where the runtime supports it.
- **Browser storage:** the plugin does not persist the key, and the card/dialog receive only the redacted status described above.
- **Git/repository:** `.gitignore` excludes environment files, credentials, state JSON files, and logs; `scripts/check-secrets.js` scans runtime files for likely key and bearer-token material in CI.

## Data validation

- **Usage payload:** requires `{ usage: { rolling, weekly, monthly } }`; each meter needs a finite `percent` in `[0, 100]`, an optional parseable ISO `resetsAt` of at most 64 characters, and a known or `unknown` status. Anything else becomes `invalid-response`.
- **Catalog payload:** requires a list shape; keeps at most 200 models; caps ids at 200 characters and names/descriptions at 200/2,000; strips control characters from all model strings; accepts only `text`/`image` input modalities; prices must be finite and non-negative; missing limits fall back to documented defaults. `release_date` must match `YYYY-MM-DD`, `status` is capped at 20 characters, and only up to eight finite positive multiplier factors are retained.
- **Credential description:** `workspace.name` is capped at 80 characters, scopes are ASCII `[A-Za-z0-9:_-]` capped at 32 entries, and the expiry must parse as an ISO timestamp. The account email, user id, credential id and key prefix are never copied, so the state file contains no `oc_sk_` material. On a failed `/me` refresh the old workspace, expiry, permissions and scopes are cleared and only the failure code is retained.
- **CSV export:** requires the official header columns, parses quoted fields and CRLF/LF, and the Host refuses to request it at all unless a non-empty Go catalog is cached, then passes those ids as the filter. It caps the unfiltered/unknown universe at 500 distinct models, clamps every number to a finite non-negative value, and refuses malformed or oversized input.
- **State file:** `normalizeState` is the single trust boundary for data read from disk. It accepts only version 1, drops unknown keys, deep-copies every section, bounds arrays and string lengths, sanitizes ledger model ids, and rejects invalid values. Preferences (max 200 selected ids, allowlisted column order), first-sighting timestamps (max 500), the baseline watermark and alert watermarks (thresholds 80/90/100 only) are normalized the same way; malformed derived sections degrade to defaults instead of quarantining the ledger. Model ids are capped at 200 characters and `__proto__`/`constructor`/`prototype` are rejected so a hostile model id cannot pollute object prototypes.
- **Session header:** the `x-opencode-session` value is restricted to `[A-Za-z0-9._-]`, trimmed to 128 characters, and never derived from model content.
- **Startup readiness:** the state file is loaded and the startup ledger is merged before `persist()` writes durable state, and every HTTP route awaits initialization after its authentication/method gate. Early requests therefore see loaded state and cannot clear selections or leave stale key metadata behind.
- **No dynamic code or remote content:** the plugin does not evaluate strings as code, does not render remote HTML/markdown from API responses, and its detail document references a packaged local SVG image only. API-provided strings are rendered as text.

## Alert sounds

Threshold beeps are generated with the Web Audio API (a short synthesized tone), not an audio file, a system-sound path, or a network resource. The plugin never receives microphone or media-capture permission. Browsers may keep the audio context suspended until the page has seen a user gesture, in which case the beep is skipped rather than retried aggressively; multiple tabs of the same profile each play their own tone, and nothing plays while the page is closed. The acknowledgement is stored in the plugin state so a reload does not replay a threshold that was already announced.

## Local ledger contents

The ledger stores one bucket per UTC day and model:

- request count;
- input, output, cache-read, cache-write, and reasoning token counters;
- an estimated allowance in USD, computed from official catalog prices and time-based multiplier rules;
- the model's last-used timestamp.

It retains 95 daily buckets (pruned on every durable write and on load), keeps at most 500 models (least-recently-used eviction), and lives in the per-profile state file under `$DSH_HOME/opencode-go/`. The dialog summarizes the last 30 days. The ledger contains **no** prompts, completions, message text, file contents, conversation ids, request headers, endpoint URLs, account identifiers, or credentials.

The optional official export is aggregated into per-model rows (provider, requests, token totals, cost) and kept in Host memory only; it is not written to the state file and disappears when DSH restarts. Because the export is workspace-wide, treat any screenshot of that panel as potentially showing aggregate data from other workspace members.

## Same-user caveat

DSH's credential store and this plugin's state directory are protected only by the operating-system user account. Any process, script, or person with access to that account (including backups and home-directory sync tools) can read the DSH credential store and the local ledger. The plugin cannot defend against that. Use separate OS accounts for stronger isolation, avoid screen-sharing the setup dialog while pasting a key, and rotate the key in the OpenCode console if it may have been exposed.

## Reporting a vulnerability

Report vulnerabilities through the repository's **Security → Report a vulnerability** GitHub private security advisory. If this is an unpublished local build, contact the maintainer through the channel that delivered the package. No dedicated security email address is published for 0.3.x.

Please include the package version, DSH version and profile kind, platform, the affected route or flow, whether a credential could have been exposed, reproduction steps (redact real keys), and whether the issue affects the Host plugin or the browser bundle. Do not open a public issue for an unfixed credential-handling problem, and never paste a real API key into a report. Reports are handled on a best-effort basis; upstream issues in OpenCode or DSH should be reported to those projects.

## Explicit non-goals

- The plugin is not a credential vault and does not sandbox DSH or other plugins.
- It does not provide confidentiality or tamper resistance against the same operating-system user.
- It blocks `opencode-go` inference when the provider row drifts from the official endpoint, but does not control DSH's separate Models-page model-discovery probe or other plugins reading the same credential reference.
- It does not verify OpenCode's billing, and its local estimates are not authoritative.
- It does not keep an audit log of model requests beyond the aggregate ledger counters described above.
- It does not encrypt the local state beyond OS filesystem protections.
- It does not scrape the official Go web page, so HTML-only annotations (“Limited time”, “Limited regions”) are neither parsed nor trusted.
- It does not guarantee that a threshold sound is audible: browser autoplay policy, muted system audio, or a closed page can suppress it, and the visual notice remains the authoritative signal.
