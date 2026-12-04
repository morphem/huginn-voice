# huginn-voice — dictate into Claude Code with your own GPU

`/huginn` streams the microphone to your own Huginn server (`/api/dictate`, Huginn ≥ 1.147.0), which
transcribes on its own GPU with faster-whisper `large-v3`. Nothing goes to Anthropic or to any other
cloud speech service, and this works with any model provider (for example GitHub Copilot).

```
/huginn         start listening (the band above the prompt: ● Huginn listening … [ Stop ])
…speak…         what you are saying shows in the box in grey; at a short pause it turns into
                the decoded phrase in plain text
Enter           the final text replaces the phrases, then the prompt is sent and listening stops
[ Stop ]        the same without sending: click it, or ctrl+x tab, then Enter (or s)
```

Two passes over the same audio:

- **While you talk:** a grey preview, then phrases (beam 5, the glossary, the text said before) land
  in the box. The band above the prompt stays one line, so the conversation does not jump.
- **In the background:** about every 12 s of audio is decoded again the way Huginn decodes a recorded
  thought (the capture beam, the glossary, the same decode settings). On stop or Enter only the last
  chunk is still open, so the final text arrives about 1.5 s after you stop, and replaces the phrases
  in one step.

If you edit a dictated phrase by hand before stop, the final for that part is dropped and your edit
stays.

The microphone opens first, while the client connects, and the band says *listening* as soon as it
is open: what you say before the server is ready is held and sent, so the first words are not lost.

**Saved as a thought (option `save`, on by default).** The client also records the whole session as
one continuous file, with your real pauses. After stop it hands the file (and, on clean finalize,
the assembled `/api/dictate` finals transcript beside it) to a detached upload, so nothing waits
for it: Huginn ≥ 2.2.0 archives the audio and commits the prompt immediately in the **`prompts`**
space without decoding the audio a second time (older servers or failed sessions fall back to
full-file transcription). The cosmos hides `prompts` by default (switch to it with the *Prompts*
chip). A session in which nothing was heard is not sent. A file that fails to upload stays in
`~/.cache/huginn-voice/` (the reason is in `upload.log` there). Set `save` to `off` to keep nothing.
The live streaming itself still creates no note and no job.

Stopping never needs the prompt box: once the box holds dictated text, a typed `/huginn` would become
part of that text. Escape cannot stop listening: over text in the box it belongs to Claude Code, and
a plugin does not receive it.

Versions: `v0.2.1` (tag) is the phrase-only version on the older `/api/ear`. It is the fallback if the
streaming version misbehaves.

## Windows: hold a key, speak, let go (any app)

For Teams, mail or any text field on a Windows machine with WSL: **hold Right Ctrl, speak, let go**,
and the text is typed where the cursor is, about a second later. It never presses Enter: you read
the text and send it yourself. Same server, decoder and glossary as `/huginn`; the session is kept
in Huginn's `prompts` space with source `hotkey`, apart from your thoughts and your agent prompts.

Needs [AutoHotkey v2](https://www.autohotkey.com/) on Windows and this clone in WSL (with ffmpeg):

```
git clone https://github.com/morphem/huginn-voice ~/.local/share/huginn-voice   # or: git pull
sh ~/.local/share/huginn-voice/scripts/install-hotkey.sh              # --autostart: run at sign-in
```

The script keeps your key in `~/.config/huginn-voice/env` (asked once; `wsl.exe` does not read
`~/.bashrc`) and writes `huginn-hotkey.ahk` to your Windows home folder. Double-click it: a green
**H** appears by the clock. Hold the key: the tooltip says *wait…*, then *speak* once the
microphone is open (under a second: a helper waits in WSL with the microphone closed, so a press
does not start WSL again). Words said before *speak* may be lost. The text ends with a space, so
the next sentence follows it. Settings in the same env file:
`HUGINN_MIC` (default `RDPSource`), `HUGINN_URL`, `HUGINN_SAVE=off`.

**English:** press **Right Shift** too, at any moment while you hold Right Ctrl, and speak Polish:
the text is typed in friendly, correct English (names such as ONEKEY or Reltio kept as they are),
and the tooltip shows the Polish that was heard for a few seconds, so you can check it. Needs
Huginn ≥ 1.151.0 (`POST /api/translate`). If the translation fails, the Polish is typed instead.

## OpenCode

The same dictation works in OpenCode from this repository, on the same engine (`bin/huginn-ear.py`)
and the same server:

- OpenCode 2.x: `opencode2/tui.tsx`, a TUI plugin for the V2 API (`@opencode/plugin/tui`).
- OpenCode 1.x (≥ 1.18.33): `opencode/huginn-voice.tsx`, built to `opencode/huginn-voice.js`.

```
git clone https://github.com/morphem/huginn-voice ~/.local/share/huginn-voice
sh ~/.local/share/huginn-voice/scripts/install-opencode.sh     # again to update (it pulls)
```

The script reads `opencode --version`. For 2.x it adds the `opencode2` directory to
`~/.config/opencode/cli.json`. For 1.x it points `~/.config/opencode/tui.json` at the plugin file.
Do not use `opencode plugin github:morphem/huginn-voice`: it installs into a cache directory named
`github:morphem`, and OpenCode 1.18.33 does not load a plugin under a path with a colon in it.

| Key | What it does |
|---|---|
| `/huginn` or **alt+h** | start listening; alt+h also works with text in the box |
| …speak… | the phrase being spoken shows in the band under the box; at a pause it is appended to the box |
| **Enter** | finalizes, swaps in the final text, sends, and stops |
| **alt+h** | stops without sending (or `/huginn` on an empty box, or ctrl+p → *Huginn*) |

Differences from Claude Code: the preview of the phrase being spoken is in the band under the box,
not grey inside it (OpenCode's box has no styled ranges), and stopping has a key of its own.
Options go in the plugin entry, or in the environment. The key comes from `HUGINN_API_KEY` unless
`api_key` is set there.

- 2.x, `cli.json`: `{"package": "…/opencode2", "options": {"mic": "RDPSource", "save": "on", "key": "alt+h"}}`
- 1.x, `tui.json`: `["…/opencode/huginn-voice.js", {"mic": "RDPSource", "save": "on", "key": "alt+h"}]`

How it works in 2.x: the V2 API has no prompt component for plugins. When dictation starts, the
plugin takes the focused prompt textarea (`renderer.currentFocusedRenderable`) and reads and writes
its text. It sends with the host command `prompt.submit`. While listening, a keymap layer with a
high priority owns Enter. The band is a claim on the `prompt.footer.status` slot. OpenCode 2.x
compiles the `.tsx` itself, so there is no build step.

### OpenCode Desktop (Windows, with WSL)

Design notes, findings, and the backlog: [`docs/opencode-desktop.md`](docs/opencode-desktop.md).

`desktop/` is a GUI plugin for OpenCode Desktop on Windows: a **Huginn** pill above the prompt box.

```
sh ~/.local/share/huginn-voice/scripts/install-desktop.sh     # again to update
```

| Control | What it does |
|---|---|
| the pill, **alt+h** or `/huginn` | start listening; again to stop |
| …speak… | the pill shows the phrase being spoken; at a pause the phrase goes into the box |

How it works: OpenCode Desktop loads GUI plugins from its own Windows server, which reads only
`%USERPROFILE%\.config\opencode\opencode.json`. The script builds `desktop/` in WSL (bun, or node and
npm), copies the bundle to `%USERPROFILE%\.local\share\huginn-voice-desktop`, and lists it there. The
plugin's main process runs `bin/huginn-ear.py` from this clone through `wsl.exe` (the script goes in
on stdin) and stops it with `kill -INT`. The window writes phrases into the composer with
`composer.insert` and the finals with `composer.setText`. It never sends: Enter stays the app's, and
you send the prompt yourself. Dictation keeps going while you use another window. `wsl.exe` does not read `~/.bashrc`: the key comes
from `~/.config/huginn-voice/env` or `~/.huginn-env`. Options go in the plugin entry in the Windows
config: `api_key`, `url`, `mic`, `save`, `python`, `ear`, `key`, and `distro` (default: the default
WSL distribution).

How it works in 1.x: the plugin replaces the `home_prompt` and `session_prompt` slots with OpenCode's own
`Prompt` and keeps its ref, so it can read and write the text; while listening it binds Enter in a
layer of its own, because the prompt's `onSubmit` fires only after the box is already cleared.
OpenCode 1.x compiles JSX only for plugin files outside `node_modules`, so the package ships
`opencode/huginn-voice.js`, built by `scripts/build-opencode.sh`. Rebuild and commit it after every
change to the `.tsx`.

The script also moves Huginn's older OpenCode integration (`/huginn` and `/huginn-refine` as
markdown commands plus `plugins/huginn.ts` in `~/.config/opencode`) to a backup folder, because both
register `/huginn`.

## Requirements

- `python3` and `ffmpeg` on the path (the client `bin/huginn-ear.py` is stdlib only).
- A PulseAudio source. Under WSL2 (WSLg) the Windows microphone is `RDPSource`, the plugin's default.
  List the sources with `ffmpeg -sources pulse`.
- A named Huginn user key.

## Install

From a clone or a local folder:

```
/plugin marketplace add /path/to/huginn-voice
/plugin install huginn-voice@huginn-voice
```

From GitHub:

```
/plugin marketplace add morphem/huginn-voice
/plugin install huginn-voice@huginn-voice
```

The install screen asks for the options below. For a one-off try without installing:

```
HUGINN_API_KEY=… claude --plugin-dir /path/to/huginn-voice
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `api_key` | — | Huginn key (stored in secure storage). Empty: `HUGINN_API_KEY` from the environment |
| `url` | `https://huginn.prawdzik.eu` | the Huginn server |
| `mic` | `RDPSource` | pulse source (the Windows microphone under WSL2); `default` follows the system |
| `python` | `python3` | interpreter for the client |
| `save` | `on` | `off`: do not keep the recording as a thought in the `prompts` space |

## Test the engine without Claude Code

```
HUGINN_API_KEY=… python3 bin/huginn-ear.py                  # speak; Ctrl-C stops and flushes
HUGINN_API_KEY=… python3 bin/huginn-ear.py --input talk.webm  # stream a recording instead
```

Each output line is JSON: `pid`, `mic`, `ready`, then `partial` / `phrase` / `final`, then `done` or
`error`. `HUGINN_SAVE=off` keeps the test session from being sent as a thought.

## Develop

```
claude plugin validate .
claude plugin test .          # tests/ear.test.ts fakes the client at process.spawn
```

## Known limits

- The live text arrives per **phrase** (after 300 ms of silence), not word by word; the grey preview
  in the box covers the phrase you are saying. The final text replaces it on stop.
- A spoken stop word is built but OFF (`VOICE_STOP` in `hooks/register.tsx`): in a test „koniec”
  stopped and „stop” did not, likely because the ear drops speech under 400 ms before decoding.
- Stop uses `kill -INT`, so the plugin needs a POSIX host (Linux, WSL, macOS).
