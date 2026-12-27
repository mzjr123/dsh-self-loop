# dsh-self-loop

[![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.1-blue)](https://github.com/deepseek-ai/deepseek-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Inject a local Markdown file into every DeepSeek Harness agent step. Edit the file and the next step uses the new text — no DSH restart required.**

把一份本地 Markdown 文件的当前内容，在 DeepSeek Harness 的每一个 agent step 注入当前对话；改文件后下一步生效，不用重启 DSH。

## What it does

- A Host-only DSH bundle. It adds **no tools, no commands, no UI, and no network requests**.
- Registers a dynamic system-prompt section named `local:self-loop` (order `100`). On every proposed agent step the plugin reads the configured Markdown file again:
  - unchanged text → nothing new is written to the conversation;
  - changed text → DSH records an ordinary `system/message` update that replaces the earlier instructions from `local:self-loop`;
  - empty file → the section is cleanly withdrawn;
  - missing, unreadable, or oversized file → a short diagnostic notice is injected instead of throwing, so prompt assembly never breaks.
- The `chat` and `minimal` presets use a complete persona that discards ordinary prompt sections. For those two presets the plugin registers a `required: true` runtime-context fallback with the same name and text, so they receive the file as a runtime-context reminder instead. Other presets get the system-prompt section only and never a duplicate.
- Disabling or removing the plugin retires the section; DSH appends its standard "no longer apply" notice.

## Requirements

- **DSH `0.4.0-rc.1`** (`engines.dsh: "^0.4.0-rc.1"`). Tested on the Windows desktop profile with `@deepseek-ai/dsh` `0.4.0-rc.1`.
- No other dependencies.

## Install

### From GitHub

In DSH Desktop: **Plugins → Add plugin**, then enter:

```text
https://github.com/mzjr123/dsh-self-loop
```

Or from the DSH CLI:

```sh
dsh plugin --profile <profile> add github:mzjr123/dsh-self-loop
```

Then open **Plugins** and make sure **Live Instructions · Every-Step Injection** is enabled.

## Use

1. By default the plugin reads `$DSH_HOME/self-loop.md`, or `~/.dsh/self-loop.md` when `DSH_HOME` is not set. Create that file, for example:

   ```markdown
   ## Working rules

   - Read the repository before changing it.
   - Keep answers short and state what you verified.
   ```

2. Send a message. The next agent step receives the file contents.
3. Edit the file while DSH is running. The next step receives the new text; no restart is needed.

### Configuration

Override the row in your profile's `cordis.patch.yml` (or through the plugin page if your host exposes the row config). A matching override replaces the **whole** config object, so restate every field you need.

```yaml
- id: dsh-self-loop
  name: dsh-self-loop
  config:
    path: 'C:\Users\you\.dsh\self-loop.md'
    order: 100
    contextOrder: 250
    maxBytes: 65536
    completePresets:
      - chat
      - minimal
```

| Field | Default | Meaning |
|---|---|---|
| `path` | `$DSH_HOME/self-loop.md` (or `~/.dsh/self-loop.md`) | Markdown file read on every step. Relative paths resolve against the DSH process working directory. |
| `order` | `100` | Order of the system-prompt section. |
| `contextOrder` | `250` | Order of the runtime-context fallback used by complete-prompt presets. |
| `maxBytes` | `65536` | UTF-8 size limit; a larger file produces a diagnostic notice instead of being injected. |
| `completePresets` | `['chat', 'minimal']` | Preset ids that receive the runtime-context fallback. Set `[]` to disable the fallback. |

## How it works

- `ctx.systemPrompt.section({ name: 'local:self-loop', order: 100, interpolate: false, text: read })`
- `ctx.systemPrompt.context({ name: 'local:self-loop', order: contextOrder, interpolate: false, required: true, text: ... })` for the complete-preset fallback.
- `interpolate: false`: the file is arbitrary prose and may contain `{{...}}`; it is injected literally, never evaluated as a template.
- The file is read as UTF-8; a leading BOM is stripped, CRLF/CR is normalized to LF, and surrounding whitespace is trimmed. Interior text is unchanged.
- The plugin resolves the active preset through `ctx.agentPresets.presetForSession(session)` when available, falling back to `session.header.agentPreset`.

## Verify locally

The repository ships a self-contained Cordis composition test against the real installed DSH packages (`@deepseek-ai/cordis`, `@deepseek-ai/dsh-system-prompt`). It writes only temporary fixtures inside this package.

```powershell
$env:DSH_NODE_EXECUTABLE = 'C:\path\to\DeepSeek Harness.exe'
$env:DSH_INSTALL_DIR = 'C:\path\to\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
.\run-tests.ps1
```

On DSH `0.4.0-rc.1` this prints `RESULT: 8/8 passed — real Cordis + real dsh-system-prompt assembly on DSH 0.4.0-rc.1`. The tests cover: injection verbatim, hot-reload on the next step, missing/empty/oversized files, the complete-preset fallback, disposal, and the read-only evidence probe.

After installing you can also inspect real session evidence:

```powershell
.\verify-installed.ps1
.\verify-installed.ps1 -VerifyArgs '--since','2026-12-27T00:00:00Z'
```

The probe is read-only and inspects DSH session logs for `local:self-loop` evidence. It needs the DSH Electron runtime (set `DSH_NODE_EXECUTABLE`) and, when it cannot infer your session directory from `DSH_HOME`/`DSH_PROFILE_DIR`, pass `--sessions <dir>` through `-VerifyArgs`.

## Privacy and safety

- Local-only: the plugin performs no network requests and sends no telemetry.
- It reads exactly one file (`path`) and injects its text into model requests. **Do not put secrets in that file** — whatever is in it becomes part of the prompt sent to your configured model provider.
- The plugin does not write files, run commands, or expose tools.
- Disabling the plugin stops injection; the previous text may remain in older conversation history with DSH's replacement/retirement notices.

## Limitations

- One shared file applies to every session of the profile; there is no per-session file selection.
- It is an instruction-injection helper, not a memory store, skill loader, or policy enforcement mechanism.
- The fallback covers `chat` and `minimal`; if you use another complete-prompt preset, add its id to `completePresets`.
- The file is re-read on each proposed step, not on every retry of the same accepted assembly.

## License

[MIT](LICENSE) © 2026 mzjr123
