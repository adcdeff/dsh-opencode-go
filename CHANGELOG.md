# Changelog

All notable changes to `dsh-opencode-go` are documented in this file. The format follows Keep a Changelog, and the project uses Semantic Versioning.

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
