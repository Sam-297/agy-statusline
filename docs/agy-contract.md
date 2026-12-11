# agy statusLine contract (observed)

How agy actually runs a `statusLine` command and what it sends. Everything here was **measured on 2026-09-24** against agy 1.2.3 → 1.2.10 on WSL2 Ubuntu and on native Windows 11 (PowerShell 5.1, no `sh` on PATH), by driving the real agy TUI in tmux. Payload fixtures: [`tests/fixtures/payloads/`](../tests/fixtures/payloads/). Tooling: [`scripts/capture-payload.mjs`](../scripts/capture-payload.mjs).

If you change behavior based on this doc, re-verify it first: agy updates itself silently (it went 1.2.3 → 1.2.10 during the session).

**Re-checked on 2026-11-28 against agy 1.5.19 on WSL2 Ubuntu** (startup, one prompt, a resize, Shift+Tab cycling). Invocation (`sh -c`), timing, and the payload schema are unchanged except for the 1.5 notes below. Fixture: `linux-1.5.19-auto.json`. Windows (still agy 1.4.12 there) was checked for the 2.1 changes: two-line output, and replacing the package while agy refreshes (no `⚠ Statusline Error`).

**Re-checked on 2026-12-11 against agy 1.5.29 on WSL2 Ubuntu and Windows:** nothing broke, but how Windows launches the command was worked out properly (see Invocation). One new field, `conversation_title`, and quota windows depend on the plan (see `quota` below).

## Configuration

`~/.gemini/antigravity-cli/settings.json` (Windows: `%USERPROFILE%\.gemini\antigravity-cli\settings.json`):

```json
"statusLine": { "type": "command", "command": "<command string>", "enabled": true }
```

- `type` must be `"command"`. (v1's `--setup` printed `"custom"`, which was wrong.)
- It can also be set live from inside agy with `/statusline <command>` (persists to settings.json). `/statusline delete` reverts to the built-in; `/statusline on|off` toggles it.
- `hooks.json` plays no part in the status line.

## Invocation

**The status line runs before agy asks "Do you trust this folder?"** (both OSes), with the folder as its cwd. So nothing in the folder can be trusted: not its programs, not its `.git`, not even its name. We only touch its `.git` once `agent_state` shows it's trusted (`isTrusted` in `src/core/data.js`).

| | Linux | Windows |
|---|---|---|
| How it runs | `sh -c "<command>"` | `cmd /c "<command>"`, also when an `sh` is on PATH |
| Program lookup | PATH | **the folder agy is in, then PATH.** A bare `node` runs the folder's own `node.exe` if it has one |
| Quoted path with spaces | works | **broken.** agy escapes inner quotes as `\"`, which `cmd` doesn't understand, so they reach the program literally (`Cannot find module 'C:\Users\x\"C:\Users\x\agy'`) |
| Bare command on PATH (e.g. a `.cmd` shim in `%APPDATA%\npm`) | works | **works, even if the shim's target path has spaces** |
| 8.3 short path | n/a | works, but 8.3 names can be disabled per volume |
| cwd | the agy workspace dir | the agy workspace dir |
| stdout | a pipe (`isTTY` false) | a pipe |
| env | inherited. agy does **not** set `NO_COLOR`, `COLUMNS` or `FORCE_COLOR` | inherited |

**Design rule (Windows):** register `set NoDefaultCurrentDirectoryInExePath=1& ` followed by `node <absolute path, no spaces>` or a single bare token resolved on PATH (our npm shim), never quoted. The `set` makes `cmd` skip the current folder when it looks for `node`. An absolute path to `node.exe` isn't an option: by default it's under `C:\Program Files`, and the space can't be quoted. See `chooseCommand` in `src/cli/install.js`. (agy rewrites `&` as `\u0026` in settings.json; same command.)

## Timing & failure

- **Frequency:** event-driven, not polled. The command is called on startup, on agent state changes, during streaming, on terminal resize (usually 2 calls per resize), and while typing in the prompt. Calls come in bursts, with a median gap of ~300 ms and a minimum of 4 ms. There are no calls while idle.
- **Timeout:** between 4 s and 5 s. On Linux the process gets SIGKILL (no SIGTERM first). On Windows the direct child is killed, but **a grandchild `node` launched via a `.cmd` keeps running to completion (orphaned)**. We must enforce our own deadline well below 4 s and exit on our own.
- **What counts as a failure:** a non-zero exit, or the timeout. Output is discarded and agy prints a **visible `⚠ Statusline Error` block in the chat transcript**, with stderr included. It says "Statusline disabled after N consecutive failures", but 14 consecutive failures did not trigger it.
- **stderr on exit 0:** ignored and not shown. That's safe for diagnostics, but nobody will ever see it.
- **On timeout:** Linux blanks the status line. Windows showed the previous output.

**Design rule:** always exit 0 and render *something* (even an empty line) quickly. Never exit non-zero because of payload, config or render problems.

## Output

- Multi-line output is supported: every line is shown below the prompt.
- 24-bit ANSI color, emoji and CJK render correctly.
- There's no truncation or wrapping control from agy's side. Width is ours to manage using `terminal_width`.

## Payload

~1.6 KB of JSON on stdin, closed after writing. The same schema on Linux and Windows. Fields (all observed):

| Field | Type / example | Notes |
|---|---|---|
| `cwd` | `"/home/user/projects/demo"` | same as `workspace.current_dir` |
| `workspace.current_dir`, `workspace.project_dir` | string | |
| `session_id`, `conversation_id` | uuid, or `""` at startup | identical values |
| `transcript_path` | path to `transcript.jsonl` | |
| `model` | `null` at startup, then `{ id, display_name, effort? }` | e.g. `"Claude Opus 4.6 (Thinking)"`. 1.5.19: never `null`, and `display_name` is there from the first call. `effort` (e.g. `"xhigh"`) shows up a moment later |
| `version` | `"1.2.3"`, `""` at startup | agy version |
| `product` | `"antigravity"` | |
| `agent_state` | `authenticating` → `initializing` → `idle` / `working` | stays at the first two while agy asks whether to trust the folder (checked on Linux and Windows, 1.5.29). agy's code also has `tool_use`, `reviewing`, and `error` (a bad value in its settings.json, shown *before* the trust question) |
| `context_window.total_input_tokens` / `total_output_tokens` | number | cumulative |
| `context_window.context_window_size` | `250000`, `1048576` for Gemini 4 (1.5.19) | `0` at startup |
| `context_window.used_percentage` / `remaining_percentage` | float | |
| `context_window.current_usage` | `null`, or `{ input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens }` | last turn |
| `exceeds_200k_tokens` | `null` at startup, then bool | |
| `quota["gemini-5h" \| "gemini-weekly" \| "3p-5h" \| "3p-weekly"]` | `{ remaining_fraction, reset_time (ISO), reset_in_seconds }` | `3p` = third-party models (Claude, GPT). Not every plan has all four: "Antigravity Starter Quota" sends only `gemini-weekly` |
| `conversation_title` | string | **new by 1.5.29.** Appears after the first prompt |
| `plan_tier` | `"Google AI Pro"` | |
| `email` | the account email | personal data. Don't show it by default or in screenshots |
| `sandbox.enabled` | bool | |
| `terminal_width` | number | updates on resize |
| `cycle_mode` | `"plan"` / `"accept-edits"` / `"auto"` | **new in 1.5.** The Shift+Tab mode. Shift+Tab cycles auto → plan → default → accept-edits. **The default mode (agy asks before acting) omits the field**, and so do the first few startup calls |
| `vcs` | `{ "type": "git" }` | **only present inside a repo. No branch name.** There is **no `git` object** anymore |

Not observed but present as types in the agy binary (probably omitted when empty): `StatusLineCost`, `StatusLineVim`, `StatusLineSubagent`, `StatusLineAgent`, `StatusLineBattle`. Don't build on them until they have been seen in a payload.

agy sends no diff stats either. The `git_changes` segment runs git itself, cached for 2 s. Measured on 2026-12-11: a Linux render goes from ~23 ms to ~28 ms on the refreshes that run git, a Windows one from ~55 ms to ~97 ms.

Fields v1 relied on that **don't exist** anymore: `git.branch`, `git.cwd`, `artifact_count`, `tool_confirmation_pending` (the last two may have been dropped since 1.0.10).

## Performance

Medians of interleaved runs, 2026-09-24. On Windows, every command is launched through `cmd /c`, as in agy.

| | Linux (WSL2) | Windows |
|---|---|---|
| bare `node -e 0` | ~23–27 ms | ~86 ms |
| v1 render | ~74 ms (via `status-line.sh`) | ~133 ms direct, ~136 ms via `status-line.cmd` (never worked in agy; see above) |
| v2 render, sources (git checkout / `npm link`) | ~45 ms | ~144 ms |
| **v2 render, published package** (one-file bundle) | **~40–45 ms** | **~118 ms** (registered as `node <path>`) |
| v2 via npm's `agy-statusline.cmd` shim | n/a | ~138 ms (the fallback when the install path has spaces) |

Where the time goes on Windows: each ESM file costs ~3.5 ms to load, which is why the render path ships as one bundle (`scripts/build.mjs`). npm's `.cmd` shim adds ~20 ms, which is why `install` registers `node <path>` directly whenever the path has no spaces. `Intl.Segmenter` (~8–10 ms) and `Intl.DateTimeFormat` (~4 ms) construction are avoided on purpose.

## Distribution notes

- `agy plugin install <dir>` symlinks/copies a directory into `~/.gemini/config/plugins/`. It doesn't touch `statusLine`, so a plugin can't register a status line by itself.
- agy-hud (the competitor) is an npm package. Its installer copies the runtime into `~/.gemini/antigravity-cli/agy-hud-runtime`, writes `statusLine` into settings.json itself (and clears it on uninstall), and on Windows registers a quoted `.cmd` path, which per the table above may break for usernames with spaces.
- PowerShell's default execution policy blocks `.ps1` scripts (seen: `npm.ps1 cannot be loaded`), so any `.ps1` entry point is a non-starter on stock Windows.
