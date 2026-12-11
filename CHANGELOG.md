# Changelog

## 2.1.4 (2026-12-11)

**Security fixes, please update:** `agy-statusline update`. On Windows, run `agy-statusline.cmd update` in a terminal outside your project folder.

- When agy's own `settings.json` has an invalid value, agy shows the status line before asking whether to trust the folder, with a state 2.1.3 took for trusted. The branch and the `(+54 -6)` count now wait for the trust question in that case too.
- **Windows with Volta, proto or mise:** the `node` these put on PATH reads settings from the open folder, and Volta's can be made to run a program from there, before you trust the folder. agy-statusline now registers the real Node instead. **Run `agy-statusline.cmd install` once after updating.**
- **Windows:** the update notice no longer says to type the command in agy with `!`. Windows looks for programs in the current folder first, so a folder could have run its own `agy-statusline.cmd`, or `node`, instead.
- A `.git` in a folder above the one you opened is only used if it's yours. On a shared computer, someone else could put one in `/tmp` or `C:\`.

## 2.1.3 (2026-12-11)

- **Windows: updating takes one step.** Coming from 2.1.1 or older, the launch command that 2.1.2 made safe is now replaced automatically, so you don't need to run `agy-statusline.cmd install`.
- The update notice is shorter and says what to type in agy: `!agy-statusline update` (`!` runs a command directly).

## 2.1.2 (2026-12-11)

**Security fixes, please update:** `agy-statusline update`. **On Windows, then run `agy-statusline.cmd install`** (the status line reminds you until you do).

- **Windows:** opening agy in a folder containing a `node.exe` (or `node.cmd`, …) ran that program instead of Node, even before agy asked whether to trust the folder. agy starts the status line through `cmd`, which looks for programs in the current folder first. The registered command now turns that off.
- **The git call behind `(+54 -6)`** could still be made to run a program from a malicious folder, in a harder way than the one fixed in 2.1.1. Now the branch and the count only show once you trust the folder, and git runs without the folder's own settings.
- Folder, branch and other names can no longer send terminal escape sequences (which can write to the clipboard, for example).
- Crafted files in `.git` can no longer freeze the status line. On Windows they can no longer make it contact a network share before you trust the folder.
- Caches moved from the temp folder, which can be shared with other users, to `~/.cache/agy-statusline`.

The git call is also faster: one `git` process instead of two. Its count can differ slightly from `git diff` if you set `diff.algorithm` or use `.git/info/attributes`, and with `gitChanges: 'all'` it no longer shows in repos using git's reftable storage.

## 2.1.1 (2026-12-11)

**Security fix, please update:** `agy-statusline update`.

- Opening agy in a folder with a maliciously crafted `.git` (a downloaded archive, for example) could run a program from it, through the git call behind `(+54 -6)`. If you can't update yet, set `gitChanges: 'off'`.
- The `(+54 -6)` count now also shows in Git LFS repos on Windows. Changes to LFS files themselves may be counted wrong.
- New optional segment `conversation_title`: add it to `segments` in your config. No theme shows it.
- Checked against agy 1.5.29.

## 2.1.0 (2026-11-29)

Checked against agy 1.5.19 on Linux and agy 1.4.12 on Windows.

### New default look

The `default` theme has a new look:

```
Gemini 4 Hydrogen (XHigh) | agy-statusline@main (+54 -6) | 97k/1m (9%) | G·5h 5% @00:02 | G·7d 3% @Sat Dec 5, 19:02 | v1.5.19
```

- Quota shows only the pool the current model uses (`G` = Gemini, `3P` = Claude/GPT), split into 5h and 7d. Both pools show when the model is unknown.
- Uncommitted changed lines after the branch, `(+54 -6)`: edits you haven't `git add`ed yet. `gitChanges: 'all'` counts until you commit, `'off'` turns it off.
- Token counts read `97k/1m`, and the weekly reset reads `@Sat Dec 5, 19:02`. This changes the `context` segment in every theme that uses it.
- **Want the old look back?** `agy-statusline theme classic`.

### Updates

- New `agy-statusline update` command: reinstalls from the latest GitHub release. It refuses to touch a git checkout (`npm link` setups) and says to `git pull` instead.
- Once a day, a background process checks GitHub for a new release. It never slows the status line. When one is out, a dim second line says so: `↑ agy-statusline 2.2.0 available · run "agy-statusline update" (or ask agy to run it)`. Turn it off with `updateCheck: false` or the `AGY_STATUSLINE_NO_UPDATE_CHECK` env var.

### Also

- New segments: `quota_5h`, `quota_7d`, `git_changes`, and `mode` (agy 1.5's Shift+Tab mode: `plan` / `accept edits` / `auto`; hidden in agy's default mode, where agy doesn't send it). `mode` isn't in any theme, since agy shows the mode itself.
- Config typos in the new options (`gitchanges`, `gitChanges: 'none'`) show as a `⚠` in the line.
- New `utils`: `format.formatTokens`, `format.formatDateTime`, `data.getProvider`, `options`. `formatNumber` is unchanged.

## 2.0.0 (2026-09-25)

A rebuild based on how agy 1.2.x actually behaves, measured on Linux and native Windows ([docs/agy-contract.md](docs/agy-contract.md)). Details and reasoning: [docs/audit.md](docs/audit.md).

### Install

- New install: `npm i -g https://github.com/Sam-297/agy-statusline/releases/latest/download/agy-statusline.tgz`, then `agy-statusline install`.
- `agy-statusline install` writes agy's `settings.json` for you, using a command form that works on Windows (including usernames with spaces). `agy-statusline uninstall` restores whatever you had before.
- Removed: the `agy plugin install` flow, `hooks/`, `hooks.json`, `plugin.json`. They never wired up the status line.

### Works everywhere, never breaks agy

- **Windows works.** 1.x couldn't run there: quoted paths broke, and `.ps1` scripts are blocked by default.
- Render mode always exits 0. A slow or broken segment shows `[name: timeout]` / `[name: error]` inline instead of a `⚠ Statusline Error` in your chat. There's a 300 ms budget per segment and a 3 s hard deadline.
- Config mistakes (unknown segment, syntax error, unknown theme) show as a yellow `⚠ …` in the line instead of failing silently.
- Correct width math for emoji, CJK and ANSI: segments are dropped by priority, then truncated with `…`, so lines never wrap.

### Data

- Reads the current agy payload. The git branch now shows again (agy stopped sending it; it's read from `.git/HEAD`). Context % matches agy's own number, and quota is always shown as *used* %.
- No fake placeholders at startup, and no email or session id unless you add those segments.

### Themes & config

- Themes are picked by name: `agy-statusline theme <name>`, `agy-statusline themes`, `agy-statusline preview`. Theme updates now reach you (1.x copied theme code into your config).
- All six themes were rebuilt, and there are two new ones: **`quota`** (bars and reset times for both providers' 5h and 7d windows) and **`powerline`** (needs a Nerd Font).
- Custom segments get richer `utils` (`data.*`, `format.*`, `displayWidth`, `truncate`, `width`) and can set a `priority`.
- 1.x configs keep working. `tokens`, `quota_anthropic`, `quota_openai`, `extras` and `session_id` are aliases, and `--setup`, `--load-theme` and `--list-themes` still work. `--save-theme` and `--delete-theme` were removed.

### Speed

- ~40–45 ms per render on Linux (1.x: ~74 ms) and ~118 ms on Windows, of which ~86 ms is Node's own startup. The release ships the render path as a single bundled file.

### Security

- The registered command can no longer be interpreted by `sh` if the install path contains `$(…)` or backticks.
- `uninstall` only removes the exact command that `install` registered, even if its state file was lost.
- Writing agy's `settings.json` follows symlinks (dotfile managers) and keeps the file's permissions. A `settings.json` that isn't a JSON object is refused instead of being overwritten.
- `agy-statusline theme` only edits a real `theme:` line and checks the result; otherwise it backs up your config and writes a fresh one.
