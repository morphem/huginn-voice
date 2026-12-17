// App half of Huginn Voice (Rune GUI plugin): runs once per Desktop process.
// Supervises `windows/huginn-win-mic.ps1 -Serve` (live Windows WinMM mic watcher + direct PCM
// bridge into WSL `bin/huginn-ear.py`), falls back to WSL PulseAudio when an explicit `mic` is
// pinned or PowerShell capture is unavailable, and shares state + events with every window half
// via the `huginn-voice` contract.

const plugin = require("@opencode/plugin");
const { classifyMicName, DEFAULT_MIC_PRIORITY, selectMic } = require("./mic");
const { shellQuote } = require("./text");

const STOP_WAIT_S = 15;
const DEFAULT_MIC = "RDPSource";
const DEFAULT_EAR = "$HOME/.local/share/huginn-voice/bin/huginn-ear.py";
const MAX_WIN_MIC_RESTARTS = 3;
const MAX_EVENTS = 128;

function feedJsonLines(buf, chunk, onJson) {
    const combined = buf + chunk;
    if (combined.indexOf("\n") === -1 && combined.indexOf("\r") === -1) {
        const trimmed = combined.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
                onJson(JSON.parse(trimmed));
                return "";
            } catch {
                // Keep buffering partial line.
            }
        }
        return combined;
    }
    const parts = combined.split(/\r?\n/);
    const rest = parts.pop() || "";
    for (let i = 0; i < parts.length; i++) {
        const line = parts[i].trim();
        if (!line) {
            continue;
        }
        try {
            onJson(JSON.parse(line));
        } catch {
            // Ignore non-JSON lines.
        }
    }
    return rest;
}

function sanitizeField(value) {
    return String(value || "").replace(/[\t\r\n]+/g, " ").trim();
}

module.exports = plugin.defineApp((ctx) => {
    const Process = ctx.GetService("Process");
    const Contracts = ctx.GetService("Contracts");
    const Console = ctx.GetService("Console");

    const options = ctx.options || {};
    function opt(key) {
        const v = options[key];
        return typeof v === "string" ? v.trim() : "";
    }

    const distro = opt("distro");
    const priority = opt("mic_priority") || DEFAULT_MIC_PRIORITY;
    const explicitPulseMic = opt("mic") && opt("mic").toLowerCase() !== "auto" ? opt("mic") : "";

    const initialMic = explicitPulseMic
        ? classifyMicName(explicitPulseMic, priority)
        : { label: "Laptop", name: "System default", tier: 3 };

    let state = {
        state: "off",
        partial: "",
        owner: "",
        micLabel: initialMic.label,
        micName: initialMic.name,
        micTier: initialMic.tier,
    };

    let eventSeq = 0;
    const events = [];
    let provided = null;

    let run = null;
    let devices = [];
    let winMic = null;
    let winMicReady = false;
    let winMicRestarts = 0;
    let restartTimer = null;
    let cleanedUp = false;

    function publish() {
        provided = Contracts.Provide("huginn-voice", {
            state: {
                state: state.state,
                partial: state.partial,
                owner: state.owner,
                micLabel: state.micLabel,
                micName: state.micName,
                micTier: state.micTier,
            },
            events: events.slice(),
            start,
            stop,
            refreshMic,
        });
    }

    function set(patch) {
        state = { ...state, ...patch };
        publish();
    }

    function emitEvent(owner, type, payload) {
        if (!owner) {
            return;
        }
        eventSeq += 1;
        events.push({ seq: eventSeq, owner, type, ...payload });
        while (events.length > MAX_EVENTS) {
            events.shift();
        }
        publish();
    }

    function applyIdleDeviceList() {
        if (explicitPulseMic || run) {
            return;
        }
        const best = selectMic(devices, priority);
        if (!best) {
            return;
        }
        if (best.label !== state.micLabel || best.name !== state.micName || best.tier !== state.micTier) {
            set({ micLabel: best.label, micName: best.name, micTier: best.tier });
        }
    }

    function cancelWatchdog(current) {
        if (current && current.watchdog != null) {
            task.cancel(current.watchdog);
            current.watchdog = null;
        }
    }

    function finishRun(current, code, stderrTail) {
        if (!current || current.finished) {
            return;
        }
        current.finished = true;
        cancelWatchdog(current);

        let failure = current.failure;
        if (!failure && code) {
            const lines = String(stderrTail || "")
                .trim()
                .split(/\r?\n/);
            const last = lines.length > 0 ? lines[lines.length - 1].trim() : "";
            failure = last || `the client exited with ${code}`;
        }
        if (failure) {
            Console.Warn(`[huginn-voice] dictation failed: ${failure}`);
        }
        const owner = current.owner;
        if (run === current) {
            run = null;
        }
        state = { ...state, state: "off", partial: "", owner: "" };
        emitEvent(owner, "done", { failure: failure || "" });
        applyIdleDeviceList();
    }

    function onEarLine(current, line) {
        if (!current || !line || typeof line !== "object") {
            return;
        }
        if (line.type === "pid" && typeof line.pid === "number") {
            current.pid = line.pid;
        } else if (line.type === "mic" || line.type === "ready") {
            const patch = {};
            if (state.state === "connecting") {
                patch.state = "listening";
            }
            if (line.type === "mic" && line.device && line.label && line.tier) {
                patch.micName = line.device;
                patch.micLabel = line.label;
                patch.micTier = line.tier;
            }
            if (Object.keys(patch).length > 0) {
                set(patch);
            }
        } else if (line.type === "error" && line.message) {
            current.failure = String(line.message);
        } else if (line.type === "partial" && typeof line.text === "string") {
            if (state.state === "listening") {
                set({ partial: line.text });
            }
        } else if (line.type === "phrase" && line.text) {
            state = { ...state, partial: "" };
            emitEvent(current.owner, "phrase", { id: line.id, text: String(line.text) });
        } else if (line.type === "final" && line.text) {
            emitEvent(current.owner, "final", {
                ids: Array.isArray(line.ids) ? line.ids : [],
                text: String(line.text),
            });
        }
    }

    function startWinMicHelper() {
        if (cleanedUp || explicitPulseMic || winMic) {
            return;
        }
        const ps1 = opt("win_mic_script");
        const args = ps1
            ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Serve"]
            : [
                  "-NoProfile",
                  "-ExecutionPolicy",
                  "Bypass",
                  "-Command",
                  "$p = Join-Path $env:USERPROFILE '.local\\share\\huginn-voice-desktop\\huginn-win-mic.ps1'; if (Test-Path $p) { & $p -Serve } else { exit 127 }",
              ];

        const child = Process.Spawn({
            program: "powershell.exe",
            args,
            keepStdin: true,
        });
        winMic = child;
        let outBuf = "";
        let errBuf = "";

        child.Output.Connect((stream, chunk) => {
            if (stream === "stdout") {
                outBuf = feedJsonLines(outBuf, chunk, (line) => {
                    if (run && run.directPcm) {
                        onEarLine(run, line);
                    }
                });
            } else {
                errBuf = feedJsonLines(errBuf, chunk, (ev) => {
                    if (!ev || typeof ev !== "object") {
                        return;
                    }
                    if (ev.type === "ready") {
                        winMicReady = true;
                        winMicRestarts = 0;
                    } else if (ev.type === "devices" && Array.isArray(ev.devices)) {
                        devices = ev.devices;
                        applyIdleDeviceList();
                    } else if (ev.type === "started" && typeof ev.name === "string") {
                        const info = classifyMicName(ev.name, priority);
                        set({ micLabel: info.label, micName: info.name, micTier: info.tier });
                    } else if (ev.type === "error" && ev.message) {
                        if (run && run.directPcm) {
                            run.failure = run.failure || String(ev.message);
                        }
                    } else if (ev.type === "ear_exit") {
                        if (run && run.directPcm) {
                            finishRun(run, ev.code || 0, ev.stderr || "");
                        }
                    }
                });
            }
        });

        child.Exited.Connect((exit) => {
            if (winMic === child) {
                winMic = null;
                winMicReady = false;
            }
            if (exit && exit.error) {
                Console.Warn(`[huginn-voice] Windows mic helper error: ${exit.error}`);
            }
            if (run && run.directPcm && !run.finished) {
                if (!run.stopping) {
                    run.failure = run.failure || "Windows microphone helper stopped";
                }
                finishRun(run, exit && exit.code ? exit.code : 1, "");
            }
            if (!cleanedUp && winMicRestarts < MAX_WIN_MIC_RESTARTS) {
                winMicRestarts += 1;
                restartTimer = task.delay(4, () => {
                    restartTimer = null;
                    startWinMicHelper();
                });
            }
        });
    }

    function refreshMic() {
        if (explicitPulseMic) {
            return;
        }
        if (winMic && winMicReady) {
            winMic.Write("LIST\n");
        } else if (!winMic && !cleanedUp) {
            startWinMicHelper();
        }
    }

    function pulseScript() {
        const exportsMap = {};
        if (opt("api_key")) {
            exportsMap.HUGINN_API_KEY = opt("api_key");
        }
        if (opt("url")) {
            exportsMap.HUGINN_URL = opt("url");
        }
        if (opt("save")) {
            exportsMap.HUGINN_SAVE = opt("save");
        }
        exportsMap.HUGINN_MIC_PRIORITY = priority;

        const lines = [
            "set -a",
            '[ -f "$HOME/.config/huginn-voice/env" ] && . "$HOME/.config/huginn-voice/env"',
            '[ -f "$HOME/.huginn-env" ] && . "$HOME/.huginn-env"',
            "set +a",
            `export HUGINN_MIC=${shellQuote(explicitPulseMic || DEFAULT_MIC)}`,
        ];
        for (const k of Object.keys(exportsMap)) {
            lines.push(`export ${k}=${shellQuote(exportsMap[k])}`);
        }
        const py = opt("python") ? shellQuote(opt("python")) : "python3";
        const ear = opt("ear") ? shellQuote(opt("ear")) : `"${DEFAULT_EAR}"`;
        lines.push(`exec ${py} ${ear}`);
        return lines.join("\n");
    }

    function wslArgs(rest) {
        return distro ? ["-d", distro, ...rest] : rest;
    }

    function start(windowId) {
        if (run) {
            return { ok: false, error: "Huginn is already listening" };
        }
        const owner = String(windowId || "default");
        const useDirect = !explicitPulseMic && winMic !== null && winMicReady;
        const expected = useDirect ? selectMic(devices, priority) : undefined;

        const current = {
            owner,
            directPcm: useDirect,
            child: null,
            stopping: false,
            finished: false,
            pid: null,
            failure: "",
            watchdog: null,
        };
        run = current;

        set({
            state: "connecting",
            partial: "",
            owner,
            ...(expected ? { micLabel: expected.label, micName: expected.name, micTier: expected.tier } : {}),
        });

        if (useDirect) {
            const fields = [
                sanitizeField(priority),
                sanitizeField(distro),
                sanitizeField(opt("python") || "python3"),
                sanitizeField(opt("ear")),
                sanitizeField(opt("url")),
                sanitizeField(opt("api_key")),
                sanitizeField(opt("save")),
            ];
            const wrote = winMic.Write(`DICTATE_START ${fields.join("\t")}\n`);
            if (!wrote) {
                current.failure = "could not send start command to Windows microphone helper";
                finishRun(current, 1, "");
                return { ok: false, error: current.failure };
            }
            return { ok: true };
        }

        const child = Process.Spawn({
            program: "wsl.exe",
            args: wslArgs(["--exec", "bash", "-s"]),
            stdin: pulseScript() + "\n",
            env: { WSL_UTF8: "1" },
        });
        current.child = child;
        let outBuf = "";
        let errors = "";

        child.Output.Connect((stream, chunk) => {
            if (stream === "stdout") {
                outBuf = feedJsonLines(outBuf, chunk, (line) => onEarLine(current, line));
            } else {
                errors = (errors + chunk).slice(-2000);
            }
        });

        child.Exited.Connect((exit) => {
            if (exit && exit.error) {
                current.failure = current.failure || `could not start wsl.exe: ${exit.error}`;
            }
            finishRun(current, exit && exit.code ? exit.code : 0, errors);
        });

        return { ok: true };
    }

    function stop(windowId) {
        const current = run;
        if (!current || current.stopping) {
            return;
        }
        if (windowId && current.owner && current.owner !== windowId) {
            return;
        }
        current.stopping = true;
        set({ state: "stopping", partial: "" });

        if (current.directPcm) {
            if (winMic) {
                winMic.Write("DICTATE_STOP\n");
            }
            current.watchdog = task.delay(STOP_WAIT_S + 2, () => {
                current.watchdog = null;
                if (!current.finished) {
                    current.failure = current.failure || "dictation did not finish in time";
                    finishRun(current, 1, "");
                }
            });
            return;
        }

        if (current.pid) {
            task.spawn(async () => {
                await Process.RunAsync({
                    program: "wsl.exe",
                    args: wslArgs(["--exec", "kill", "-INT", String(current.pid)]),
                    timeout: 5,
                    env: { WSL_UTF8: "1" },
                });
            });
        } else if (current.child) {
            current.child.Kill();
        }

        current.watchdog = task.delay(STOP_WAIT_S, () => {
            current.watchdog = null;
            if (!current.finished && current.child) {
                current.child.Kill();
            }
        });
    }

    publish();
    startWinMicHelper();

    ctx.Disposing.Connect(() => {
        cleanedUp = true;
        if (restartTimer != null) {
            task.cancel(restartTimer);
            restartTimer = null;
        }
        const current = run;
        if (current) {
            cancelWatchdog(current);
            if (current.directPcm && winMic) {
                winMic.Write("DICTATE_STOP\n");
            } else if (current.child) {
                current.child.Kill();
            }
            run = null;
        }
        if (winMic) {
            winMic.Write("QUIT\n", true);
            winMic.Kill();
            winMic = null;
            winMicReady = false;
        }
        if (provided) {
            provided.Withdraw();
            provided = null;
        }
    });
});
