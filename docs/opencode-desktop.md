# OpenCode Desktop integration: notes, findings, and backlog

Written 2026-11-23. Updated 2026-12-17 for OpenCode Desktop 2.6.0+ (Rune Psychoscript `desktop/gui/plugin.toml`,
contract 1.20).

This file records how the `desktop/` plugin was made, what works, what did not work, and what is open.
Read it before you change `desktop/` or `scripts/install-desktop.sh`.

## 1. What the plugin does

- A **Huginn** pill above the prompt box of OpenCode Desktop (a `ComposerPill`).
- A click on the pill, **alt+h**, or `/huginn` starts dictation. The same action stops it.
- While you speak, the pill shows the phrase being spoken. At a pause, the phrase goes into the prompt box.
- When dictation stops, the final text from Huginn replaces the phrases in one step.
- Dictation never sends the prompt. The user sends it with the normal send button or Enter.
- Dictation continues when the OpenCode window is not active. The user can read another window and speak.
- A second dictation adds text after the text that is in the box.

## 2. How it works

```
OpenCode Desktop (Windows, Rune Psychoscript)
 ├─ window (init.js)  color-tiered ComposerPill (green=DJI, blue=Sonos Ace, grey=Laptop), commands, Composer writes
 │     Composer.InsertText(phrase) · Composer.SetText(finals)
 └─ app (app.js)      Contracts.Provide("huginn-voice", ...) (state, partial, micLabel, micName, micTier)
       ├─ warm windows/huginn-win-mic.ps1 (-Serve, WinMM waveIn + DICTATE_START/DICTATE_STOP)
       │     watches Windows mics every 2.5 s; captures highest-priority mic without changing Windows default
       │     spawns WSL python3 bin/huginn-ear.py --pcm-stdin directly and streams 16 kHz mono s16le PCM -> stdin
       ▼
WSL: python3 bin/huginn-ear.py --pcm-stdin  ──wss──▶  Huginn /api/dictate (GPU, large-v3)
       stdout: JSON lines pid / mic / ready / partial / phrase / final / done / error (BOM-less UTF-8)
       stop:   DICTATE_STOP to WinMM helper -> buffer drain + EOF on stdin (falls back to WSL RDPSource if unavailable)
```

Files:

| File | Role |
|---|---|
| `desktop/gui/plugin.toml` | Rune Psychoscript manifest (`id = "huginn-voice"`, `contract = "1.20"`, `os = ["windows"]`, `capabilities = ["process"]`) |
| `desktop/gui/app.js` | App half (`plugin.defineApp`): supervises `huginn-win-mic.ps1 -Serve`, manages dictation, shares state via `Contracts.Provide` |
| `desktop/gui/init.js` | Window half (`plugin.defineWindow`): `ComposerPill`, `dictate` (`alt+h`, `/huginn`), `refresh-mic`, `Composer` writes |
| `desktop/gui/mic.js` | Pure CommonJS microphone priority and tier classification (`DJI` -> `Sonos Ace` -> `Laptop`) |
| `desktop/gui/text.js` | Pure CommonJS prompt box arithmetic (`applyFinal`, `joinText`, `shellQuote`) |
| `desktop/gui/icons/{mic,wave}.svg` | Custom `currentColor` icons for idle and recording pill states |
| `desktop/test/*.test.ts` | Unit tests for `mic.js` and `text.js` (`bun test`) |
| `scripts/install-desktop.sh` | Copies `package.json`, `gui/`, and `huginn-win-mic.ps1` to Windows and verifies `active:gui=True` |

## 3. Facts that shaped the design

1. **OpenCode Desktop loads GUI plugins from its own Windows server.** That server reads only
   `%USERPROFILE%\.config\opencode\opencode.json`. The WSL config (`~/.config/opencode`) has no effect on GUI
   plugins. So the install script writes the Windows config, and it copies the bundle to
   `%USERPROFILE%\.local\share\huginn-voice-desktop`.
2. **The microphone stays in WSL.** WSLg gives the Windows microphone to WSL as the PulseAudio source
   `RDPSource`. The existing engine `bin/huginn-ear.py` already works there, so the main process only starts it
   with `wsl.exe`.
3. **`wsl.exe` does not read `~/.bashrc`.** The script reads the key from `~/.config/huginn-voice/env`
   (written by `scripts/install-hotkey.sh`) or from `~/.huginn-env`. Plugin options win over both.
4. **The script goes to `bash -s` on stdin.** OpenCode's own WSL server uses the same method. It avoids Windows
   command-line quoting.
5. **The composer API** (`ctx.screen.current()?.composer`) has `text()`, `insert()`, `setText()`, and `focus()`.
   It has **no submit method**.
6. **There is no slot next to the send button.** `ComposerPill` (the row above the prompt box) is the nearest
   place.

## 4. What did not work, and the fixes

| Problem | Cause | Fix |
|---|---|---|
| The script did not run with `wsl.exe --exec bash -c "<script>"` | Windows command-line quoting broke the script | Send the script on stdin to `bash -s` (`main.ts`) |
| Auto-send with Enter during dictation | The composer has no submit method. The first version focused the box and dispatched a synthetic Enter. The user does not want auto-send | Removed. Enter belongs to the app. Dictation never sends (commit `fe0fd86`) |
| A new bundle did not reload in the app | The Windows server stops its file watchers when it is idle. A copied bundle was not seen | The install script sends one API request (`opencode-cli.exe api get /api/plugin`) to wake the server before it copies the bundle (commit `945615a`) |
| `cmd.exe` was not found from the install script | `cmd.exe` is not always on the WSL `PATH`, and it warns when the current folder is a WSL path | Use `/mnt/c/Windows/System32/cmd.exe` as a fallback and run it from `/mnt/c` |
| MCP servers that start Windows programs failed in the shared OpenCode service (`exited with code 1`) | The service kept `WSL_INTEROP` from a WSL session that had closed | `opencode service restart`. Not a plugin problem, but the same mechanism (`wsl.exe` interop) applies |

## 5. Known limits

1. **Windows only** (`os: ["windows"]`). On Linux or macOS Desktop, the main process would run the ear
   directly, without `wsl.exe`. This is not built.
2. **The GUI plugin API is experimental** (`./gui-experimental`). Check the pill after each OpenCode update.
3. **One dictation at a time** for all windows. Other windows show "Huginn: busy in another window".
4. Stop uses `kill -INT` in WSL. If the PID line did not arrive yet, the main process kills `wsl.exe`
   and the last open chunk can be lost.
5. Options go in the plugin entry of the **Windows** config: `api_key`, `url`, `mic`, `save`, `python`, `ear`,
   `key`, `distro`.

## 6. Test record (2026-11-12)

- The Windows server loaded the plugin (`/api/plugin`: `huginn-voice`, `gui: true`, `active`).
- The pill appeared without an app restart.
- The ear started from Windows: `ready` with `large-v3` on `cuda`, then `mic`.
- The user dictated a long message: phrases appeared during the speech, the final text replaced them after stop,
  and a second dictation added text after the first. The prompt box scrolled and did not grow without limit.
- Dictation continued while the user worked in another window.

## 7. Backlog

Ideas from the user, 2026-11-23. Not started.

1. **Mode drop-down on the pill.** The pill opens a menu (`ComposerPill` `rows` or `menu`) with modes:
   - **Plain**: 1:1 transcription (now).
   - **Corrected Polish**: the final text goes through a correction step on the Huginn server.
   - **English**: Polish speech, English text. Huginn already has `POST /api/translate` (≥ 1.151.0), which
     the Windows hotkey uses with Right Shift.
   The selected mode stays as plugin state (`Store.global`).
2. **A color per mode.** `ComposerPill` has `tone` (`success`, `warning`, `danger`) and `icon`. More colors need
   `Style` with scoped CSS.
3. **Structure the prompt.** A second action that reads `composer.text()`, sends it to a Huginn endpoint (for
   example `POST /api/refine`) or to `session.generate`, and writes the result with `composer.setText()`.
   It never sends.
4. A settings page (`SettingsPage`) for the microphone, the mode, and the key, instead of config options.
5. Linux and macOS support for the main process (run the ear without `wsl.exe`).
