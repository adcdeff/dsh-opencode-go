# Security model

This document describes the security properties of `dsh-opencode-go` as implemented for DSH `0.2.2-rc.5` (Web/Desktop HTTP UI). It covers what the plugin protects, how the OpenCode API key moves through the system, and what remains outside its control.

## Supported versions

| Component | Supported |
| --- | --- |
| `dsh-opencode-go` | 0.1.x |
| DeepSeek Harness | `0.2.2-rc.5` is the compatibility target; other versions are untested |
| Node.js | 22+ (development and tests; the Host runs on DSH's runtime) |

Security fixes land in the latest 0.1.x release. There is no LTS branch for older versions.

## Scope and threat model

Assets in scope:

1. The user's OpenCode API key, which grants Go inference and possibly workspace usage read access.
2. The local usage ledger (per-model token counts and estimated allowance) and the cached catalog/usage snapshots.
3. The optional official workspace usage export, which is workspace-wide data and may aggregate other members' activity.

Adversaries considered:

- A page from another origin trying to call the plugin's data routes or extract the key from the browser. This is mitigated by DSH's same-origin connection fence; the plugin adds no CORS headers and returns no key material.
- A malicious, compromised, or buggy `opencode.ai` response, a hostile redirect, or an oversized response. Upstream payloads are treated as untrusted and strictly validated and bounded.
- Another process running as the same operating system user. This is **out of scope** by design; see the same-user caveat.
- Accidental disclosure through logs, state files, browser storage, git, or the UI. The key is kept in one place (DSH's credential store) and never copied elsewhere.

Out of scope: operating-system or administrator compromise, DSH itself, OpenCode's servers and billing, browser extensions with page access, and any endpoint the user manually configures as the provider base URL.

Trust assumptions: DSH's Host process, its credentials service, and its settings service are trusted; DSH's web server enforces the same-origin check before plugin handlers run; TLS to `opencode.ai` relies on the runtime's normal certificate validation; the OS user account is trusted relative to other users.

## Key lifecycle

1. **Input.** The user pastes the key into the plugin's dialog. The browser sends it as a JSON body to the plugin's same-origin `POST /opencode-go/key` route. The key is not placed in a URL, query string, or fragment, and the dialog never receives it back from the Host.
2. **Validation in the Host.** The route accepts only a trimmed printable-ASCII string of 8–512 characters, rejects environment-style `NAME=value` strings and quoted values, and returns a generic `bad-request` on failure. The candidate is not logged or echoed.
3. **Verification before storage.** The Host calls the official usage endpoint with the candidate key. `401` is rejected as invalid, `403` as no Go access, and `429` as rate-limited; none of those are stored. Only a transport failure (timeout, network) stores the key with a warning and marks it unverified until the next poll.
4. **Storage.** The verified key is written to DSH's credential store under the constant reference `OPENCODE_GO_API_KEY` via the `credentials` service. The plugin reads it back only in the Host, at request time, through `credentials.resolve`.
5. **Model requests.** The `opencode-go` provider row created for DSH's `llm-pi-ai` adapter stores this credential reference, not the key. DSH's provider adapter resolves the credential and attaches it to model requests sent to the row's base URL. The plugin writes the fixed official Chat Completions base URL `https://opencode.ai/inference/go/openai/v1`. For its own control-plane calls, the key therefore leaves the Host only toward official `opencode.ai` hosts; DSH's model-request base URL remains user-editable and is separately disclosed below.
6. **Replacement and removal.** Saving a new key replaces the stored value. Clearing the key calls `credentials.unset`, stops polling, and drops the cached usage snapshot and in-memory export. The plugin does not delete the credential when the bundle itself is removed; remove the key explicitly.

The plugin never writes the key, any bearer token, or the Authorization header to its state file, logs, client, or git, and the key is redacted from every error path (errors carry only stable machine codes and fixed messages).

## Route protection

The plugin registers exact routes on DSH's web server:

- `GET /opencode-go/status`, `GET /opencode-go/detail`
- `POST /opencode-go/key`, `POST /opencode-go/settings`, `POST /opencode-go/refresh`, `POST /opencode-go/provider`, `POST /opencode-go/export`, `POST /opencode-go/ledger/clear`

Before any handler runs, every route passes DSH's `connection.requestRejection` fence, which enforces the authenticated same-origin session cookie plus Host/Origin checks. Requests that fail the fence are answered with the fence's status and never reach plugin logic; if the connection service or its fence method is unavailable, the plugin answers 503 instead of allowing the request. Route registration is scoped to the plugin's lifecycle and disposed with it.

Additional hardening: methods are checked exactly; bodies must be `application/json`, are capped at 16 KiB, and are parsed as plain objects only; responses set `cache-control: no-store` and `x-content-type-options: nosniff`; errors carry only stable codes (internal service text and upstream bodies are never forwarded to the browser). The plugin adds no CORS headers and does not expose routes outside the DSH origin.

## Official URL allowlist

The only network destinations are the frozen constants:

1. `https://opencode.ai/inference/go/v1/models`
2. `https://opencode.ai/inference/go/v1/usage`
3. `https://opencode.ai/console/api/v2/usage/export?range=30d`

`lib/fetch.js` rejects any other URL before the request is made. There is no configuration field, environment variable, or request parameter that can change these hosts. Every request uses `redirect: 'error'` so a redirect can never replay the key to another host, a fixed `user-agent: dsh-opencode-go/<version>`, a 15-second timeout, a content-length pre-check, and a streamed response cap (2 MiB for JSON, 5 MiB for the CSV export). Rate-limit `retry-after` hints are bounded to 10 minutes. The Authorization header is composed only from the explicit token argument; a caller-provided `authorization` header is ignored.

**Provider endpoint warning.** After creation, the provider row belongs to DSH Settings → Models. If a user edits its base URL away from the official endpoint, DSH will send the credential there instead. The plugin detects this (`endpointOfficial: false`) and reports it in its status, but it cannot prevent the edit. Review the provider URL before entering a key on an unfamiliar profile.

## Secret handling outside the Host

- **Client:** receives only the `configured` flag, credential source, masked hint, plan, meters, catalog models, ledger summary, in-memory export summary, and public manual-setup values. It never receives the key, a bearer token, or raw upstream payloads.
- **Logs:** plugin warnings carry a context string and a stable error code only. No key, Authorization header, request body, response body, or credential-bearing URL is logged.
- **State file:** contains settings, the cached catalog, the last usage snapshot, and the local ledger — no credential fields are accepted by the state normalizer. Writes are atomic (same-directory temp file plus rename), a corrupt or oversized file is quarantined to `*.corrupt-<timestamp>` and replaced with defaults, and the file is written with mode `0600` on POSIX where the runtime supports it.
- **Browser storage:** the plugin does not persist the key, and the card/dialog receive only the redacted status described above.
- **Git/repository:** `.gitignore` excludes environment files, credentials, state JSON files, and logs; `scripts/check-secrets.js` scans runtime files for likely key and bearer-token material in CI.

## Data validation

- **Usage payload:** requires `{ usage: { rolling, weekly, monthly } }`; each meter needs a finite `percent` in `[0, 100]`, an optional parseable ISO `resetsAt` of at most 64 characters, and a known or `unknown` status. Anything else becomes `invalid-response`.
- **Catalog payload:** requires a list shape; keeps at most 200 models; caps ids at 200 characters and names/descriptions at 200/2,000; strips control characters from all model strings; accepts only `text`/`image` input modalities; prices must be finite and non-negative; missing limits fall back to documented defaults.
- **CSV export:** requires the official header columns, parses quoted fields and CRLF/LF, and the Host refuses to request it at all unless a non-empty Go catalog is cached, then passes those ids as the filter. It caps the unfiltered/unknown universe at 500 distinct models, clamps every number to a finite non-negative value, and refuses malformed or oversized input.
- **State file:** `normalizeState` is the single trust boundary for data read from disk. It accepts only version 1, drops unknown keys, deep-copies every section, bounds arrays and string lengths, sanitizes ledger model ids, and rejects invalid values.
- **Session header:** the `x-opencode-session` value is restricted to `[A-Za-z0-9._-]`, trimmed to 128 characters, and never derived from model content.
- **No dynamic code or remote content:** the plugin does not evaluate strings as code, does not render remote HTML/markdown from API responses, and its detail document references a packaged local SVG image only. API-provided strings are rendered as text.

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

Report vulnerabilities through the repository's **Security → Report a vulnerability** GitHub private security advisory. If this is an unpublished local build, contact the maintainer through the channel that delivered the package. No dedicated security email address is published for 0.1.x.

Please include the package version, DSH version and profile kind, platform, the affected route or flow, whether a credential could have been exposed, reproduction steps (redact real keys), and whether the issue affects the Host plugin or the browser bundle. Do not open a public issue for an unfixed credential-handling problem, and never paste a real API key into a report. Reports are handled on a best-effort basis; upstream issues in OpenCode or DSH should be reported to those projects.

## Explicit non-goals

- The plugin is not a credential vault and does not sandbox DSH or other plugins.
- It does not provide confidentiality or tamper resistance against the same operating-system user.
- It does not control what DSH's provider adapter sends after the user edits the provider row.
- It does not verify OpenCode's billing, and its local estimates are not authoritative.
- It does not keep an audit log of model requests beyond the aggregate ledger counters described above.
- It does not encrypt the local state beyond OS filesystem protections.
