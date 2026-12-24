# OpenCode Go for DeepSeek Harness

[中文说明](README.md)

> **Disclaimer**: This plugin was created by **DeepSeek V4.1 Flash 1214** (AI-generated). Code and documentation are provided for reference only, "as is", without warranty of any kind. AI-generated content may contain errors; review the code and configuration before installing or using it. You use this plugin at your own risk. This project is not affiliated with or endorsed by OpenCode or DeepSeek.

View your OpenCode Go subscription usage inside DeepSeek Harness (DSH) and use OpenCode Go models through DSH's model picker.

## Preview

![Sidebar usage card](docs/preview-card.png)

![Usage details and local ledger](docs/preview-detail.png)

![Model catalog and pricing](docs/preview-catalog.png)

## Features

- **Official meters**: rolling 5-hour, weekly, and monthly usage with reset times, refreshed automatically or manually.
- **Native model provider**: adds OpenCode Go models to the DSH model picker using the official Chat Completions endpoint (requires the built-in `llm-pi-ai` plugin).
- **Model catalog**: select models to sync with the model picker, inspect pricing, context, max output, input modalities, and reasoning levels, with search and `NEW` badges.
- **Local estimate ledger**: estimates per-model allowance usage from DSH token counts and official catalog prices (for reference only, not an official bill).
- **Key and alerts**: the key is stored only in DSH's credential store (or supplied by an environment variable/`.env` file); shows key status, expiry, and permissions; 80/90/100% usage alerts with sound.
- **Lightweight**: zero npm dependencies, no build step, no telemetry; English and Chinese UI.

## Install

Requires DSH 0.4.x (verified with `0.4.0-alpha.1`) with the built-in `llm-pi-ai` plugin mounted.

- In DSH, open **Plugins → Add plugin** and enter:
  ```
  github:adcdeff/dsh-opencode-go
  ```
- Or clone/download this repository and install it from the local directory.

Fully quit and relaunch DSH after updating Host code.

## Usage

1. Click the **OpenCode Go** card at the bottom of the left sidebar (above Settings).
2. Paste your OpenCode API key and save. The plugin verifies it before storing and never replaces an existing key when verification fails; a read-only key tracks usage only, while model calls require the `Models › Request` permission.
3. Pick an **OpenCode Go** model in DSH's model picker.

## Notes

- The full key stays in DSH's credential store (or your environment/`.env`); plugin control-plane calls use fixed official `opencode.ai` URLs, and model inference refuses any provider endpoint other than the official URL. The key is never written to the state file, browser storage, or this repository; the page only shows a masked preview.
- Environment/`.env` keys cannot be removed by the plugin. Removing the local key also does not remove the DSH provider entry or revoke the key in the OpenCode console.
- Local ledger figures are estimates only; the 5-hour, weekly, and monthly meters are workspace-wide.
- See [SECURITY.md](SECURITY.md) and [CHANGELOG.md](CHANGELOG.md) for details.

## License

[MIT](LICENSE)
