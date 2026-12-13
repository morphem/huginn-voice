import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin/gui"
import { Ear, type EarState } from "./contract"
import { classifyMicName, DEFAULT_MIC_PRIORITY, selectMic, type WinMicDevice } from "./mic"
import { shellQuote } from "./text"

const STOP_WAIT_MS = 15000
const DEFAULT_MIC = "RDPSource"
const DEFAULT_EAR = "$HOME/.local/share/huginn-voice/bin/huginn-ear.py"
const MAX_WIN_MIC_RESTARTS = 3

type Line =
  | { type: "pid"; pid: number }
  | { type: "mic"; device?: string; label?: string; tier?: 1 | 2 | 3 }
  | { type: "ready" }
  | { type: "partial"; text: string }
  | { type: "phrase"; id: number; chunk: number; text: string }
  | { type: "final"; chunk: number; ids: number[]; text: string }
  | { type: "error"; message: string }
  | { type: "done" }

type WinMicEvent =
  | { type: "ready" }
  | { type: "devices"; devices: WinMicDevice[] }
  | { type: "started"; id: number; name: string }
  | { type: "stopped" }
  | { type: "error"; message: string }

type Run = {
  child: ChildProcess
  directPcm: boolean
  stopping: boolean
  draining: boolean
  pid?: number
  failure: string
  ended: Promise<void>
}

/**
 * Runs direct Windows WinMM microphone capture (no global Windows default mic change, respects
 * `DJI -> Sonos Ace -> Laptop` priority) and pipes 16 kHz mono PCM into `bin/huginn-ear.py` in WSL.
 * Falls back cleanly to WSL PulseAudio `RDPSource` if PowerShell capture is unavailable or when
 * an explicit `mic` option is configured.
 */
export const main: Plugin.MainSetup = (ctx) => {
  const options = (ctx.options ?? {}) as Record<string, unknown>
  const opt = (key: string) => (typeof options[key] === "string" ? (options[key] as string).trim() : "")
  const distro = opt("distro")
  const priority = opt("mic_priority") || DEFAULT_MIC_PRIORITY
  const explicitPulseMic = opt("mic") && opt("mic").toLowerCase() !== "auto" ? opt("mic") : ""

  let state: EarState = {
    state: "off",
    partial: "",
    owner: -1,
    micLabel: explicitPulseMic ? classifyMicName(explicitPulseMic, priority).label : "Laptop",
    micName: explicitPulseMic || "System default",
    micTier: explicitPulseMic ? classifyMicName(explicitPulseMic, priority).tier : 3,
  }
  let run: Run | undefined
  let devices: WinMicDevice[] = []
  let winMic: ChildProcess | undefined
  let winMicReady = false
  let winMicRestarts = 0
  let onWinMicStopped: (() => void) | undefined
  let cleanedUp = false

  const set = (patch: Partial<EarState>) => {
    state = { ...state, ...patch }
    provider.changed()
  }

  const wsl = (args: string[]) => spawn("wsl.exe", [...(distro ? ["-d", distro] : []), ...args], { windowsHide: true })

  const resolveWinMicScript = (): string | undefined => {
    const candidates = [
      opt("win_mic_script"),
      typeof __dirname === "string" ? resolve(__dirname, "..", "huginn-win-mic.ps1") : "",
      typeof __dirname === "string" ? resolve(__dirname, "huginn-win-mic.ps1") : "",
      process.env.USERPROFILE
        ? join(process.env.USERPROFILE, ".local", "share", "huginn-voice-desktop", "huginn-win-mic.ps1")
        : "",
    ].filter(Boolean)
    return candidates.find((p) => existsSync(p))
  }

  const applyIdleDeviceList = () => {
    if (explicitPulseMic || run) return
    const best = selectMic(devices, priority)
    if (!best) return
    if (best.label !== state.micLabel || best.name !== state.micName || best.tier !== state.micTier) {
      set({ micLabel: best.label, micName: best.name, micTier: best.tier })
    }
  }

  const startWinMicHelper = () => {
    if (cleanedUp || explicitPulseMic || winMic) return
    const ps1 = resolveWinMicScript()
    if (!ps1) {
      ctx.log.write("info", "huginn: huginn-win-mic.ps1 not found, using WSL RDPSource")
      return
    }
    let child: ChildProcess
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Serve"],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      )
    } catch (err) {
      ctx.log.write("warn", "huginn: could not start Windows mic helper", { error: String(err) })
      return
    }
    winMic = child
    let errBuf = ""

    child.stdout?.on("data", (chunk: Buffer) => {
      const current = run
      if (!current || !current.directPcm || (current.stopping && !current.draining)) return
      if (current.child.stdin && !current.child.stdin.destroyed && current.child.stdin.writable) {
        try {
          current.child.stdin.write(chunk)
        } catch {
          // WSL process already closed stdin.
        }
      }
    })

    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      errBuf += chunk
      let nl = errBuf.indexOf("\n")
      while (nl >= 0) {
        const raw = errBuf.slice(0, nl).trim()
        errBuf = errBuf.slice(nl + 1)
        nl = errBuf.indexOf("\n")
        if (!raw) continue
        let ev: WinMicEvent
        try {
          ev = JSON.parse(raw) as WinMicEvent
        } catch {
          continue
        }
        if (ev.type === "ready") {
          winMicReady = true
          winMicRestarts = 0
        } else if (ev.type === "devices") {
          devices = ev.devices
          applyIdleDeviceList()
        } else if (ev.type === "started") {
          const info = classifyMicName(ev.name, priority)
          set({ micLabel: info.label, micName: info.name, micTier: info.tier })
        } else if (ev.type === "stopped") {
          const cb = onWinMicStopped
          onWinMicStopped = undefined
          cb?.()
        } else if (ev.type === "error") {
          const current = run
          if (current && current.directPcm) {
            current.failure ||= ev.message
            try {
              current.child.stdin?.end()
            } catch {
              /* ignored */
            }
          }
        }
      }
    })

    child.on("error", (err) => {
      ctx.log.write("warn", "huginn: Windows mic helper error", { error: String(err) })
    })

    child.on("close", () => {
      if (winMic === child) {
        winMic = undefined
        winMicReady = false
      }
      const current = run
      if (current && current.directPcm && !current.stopping) {
        current.failure ||= "Windows microphone helper stopped"
        try {
          current.child.stdin?.end()
        } catch {
          /* ignored */
        }
      }
      if (!cleanedUp && winMicRestarts < MAX_WIN_MIC_RESTARTS) {
        winMicRestarts++
        setTimeout(startWinMicHelper, 4000)
      }
    })
  }

  const refreshMic = () => {
    if (explicitPulseMic) return
    if (winMic && winMicReady && winMic.stdin?.writable) {
      try {
        winMic.stdin.write("LIST\n")
      } catch {
        /* ignored */
      }
    } else if (!winMic && !cleanedUp) {
      startWinMicHelper()
    }
  }

  // Fallback bash script (used only when Windows direct capture is unavailable or `mic` is pinned).
  const pulseScript = () => {
    const exports: Record<string, string> = {}

    if (opt("api_key")) exports.HUGINN_API_KEY = opt("api_key")
    if (opt("url")) exports.HUGINN_URL = opt("url")
    if (opt("save")) exports.HUGINN_SAVE = opt("save")
    exports.HUGINN_MIC_PRIORITY = priority

    return [
      "set -a",
      '[ -f "$HOME/.config/huginn-voice/env" ] && . "$HOME/.config/huginn-voice/env"',
      '[ -f "$HOME/.huginn-env" ] && . "$HOME/.huginn-env"',
      "set +a",
      `export HUGINN_MIC=${shellQuote(explicitPulseMic || DEFAULT_MIC)}`,
      ...Object.entries(exports).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
      `exec ${opt("python") ? shellQuote(opt("python")) : "python3"} ${opt("ear") ? shellQuote(opt("ear")) : `"${DEFAULT_EAR}"`}`,
    ].join("\n")
  }

  const spawnDirectEar = (deviceName: string): ChildProcess => {
    const envArgs: string[] = []
    if (opt("api_key")) envArgs.push(`HUGINN_API_KEY=${opt("api_key")}`)
    if (opt("url")) envArgs.push(`HUGINN_URL=${opt("url")}`)
    if (opt("save")) envArgs.push(`HUGINN_SAVE=${opt("save")}`)
    envArgs.push(`HUGINN_MIC_PRIORITY=${priority}`)

    const py = opt("python") || "python3"
    const earPath = opt("ear")
    const earFlags = ["--pcm-stdin", "--device", deviceName, "--priority", priority]

    const execArgs = earPath
      ? [py, earPath, ...earFlags]
      : [
          py,
          "-c",
          "import os,sys; os.execvp(sys.executable, [sys.executable, os.path.expanduser('~/.local/share/huginn-voice/bin/huginn-ear.py'), *sys.argv[1:]])",
          ...earFlags,
        ]

    return wsl(["--exec", ...(envArgs.length ? ["env", ...envArgs] : []), ...execArgs])
  }

  const onLine = (current: Run, raw: string) => {
    let line: Line

    try {
      line = JSON.parse(raw) as Line
    } catch {
      return
    }

    if (line.type === "pid") current.pid = line.pid
    else if (line.type === "mic" || line.type === "ready") {
      const nextState = state.state === "connecting" ? ("listening" as const) : undefined
      const micPatch =
        line.type === "mic" && line.device && line.label && line.tier
          ? { micName: line.device, micLabel: line.label, micTier: line.tier }
          : {}
      const patch: Partial<EarState> = { ...(nextState ? { state: nextState } : {}), ...micPatch }
      if (Object.keys(patch).length > 0) set(patch)
    } else if (line.type === "error") current.failure = line.message
    else if (line.type === "partial") {
      if (state.state === "listening") set({ partial: line.text })
    } else if (line.type === "phrase" && line.text) {
      set({ partial: "" })
      provider.emit("phrase", { id: line.id, text: line.text }, state.owner)
    } else if (line.type === "final" && line.text) {
      provider.emit("final", { ids: line.ids, text: line.text }, state.owner)
    }
  }

  const start = (window: number) => {
    if (run) throw new Error("Huginn is already listening")

    const useDirect = !explicitPulseMic && !!winMic && winMicReady && !!winMic.stdin?.writable
    const expected = useDirect ? selectMic(devices, priority) : undefined
    const child = useDirect
      ? spawnDirectEar(expected?.name || state.micName || "Windows Mic")
      : wsl(["--exec", "bash", "-s"])

    if (!useDirect) {
      child.stdin!.end(pulseScript() + "\n")
    }

    let resolveEnded = () => {}
    const current: Run = {
      child,
      directPcm: useDirect,
      stopping: false,
      draining: false,
      failure: "",
      ended: new Promise<void>((resolve) => (resolveEnded = resolve)),
    }
    let buffered = ""
    let errors = ""

    run = current
    set({
      state: "connecting",
      partial: "",
      owner: window,
      ...(expected ? { micLabel: expected.label, micName: expected.name, micTier: expected.tier } : {}),
    })

    if (useDirect) {
      try {
        winMic!.stdin!.write(`START_PRIORITY ${priority}\n`)
      } catch (err) {
        current.failure = `could not start Windows microphone: ${String(err)}`
        try {
          child.stdin?.end()
        } catch {
          /* ignored */
        }
      }
    }

    child.stdout!.setEncoding("utf8")
    child.stdout!.on("data", (chunk: string) => {
      buffered += chunk
      let nl = buffered.indexOf("\n")

      while (nl >= 0) {
        const raw = buffered.slice(0, nl).trim()
        buffered = buffered.slice(nl + 1)
        nl = buffered.indexOf("\n")
        if (raw) onLine(current, raw)
      }
    })
    child.stderr!.setEncoding("utf8")
    child.stderr!.on("data", (chunk: string) => {
      errors = (errors + chunk).slice(-2000)
    })
    child.on("error", (error) => {
      current.failure ||= `could not start wsl.exe: ${String(error)}`
    })
    child.on("close", (code) => {
      if (current.directPcm && !current.stopping && winMic?.stdin?.writable) {
        try {
          winMic.stdin.write("STOP\n")
        } catch {
          /* ignored */
        }
      }
      if (!current.failure && code) current.failure = errors.trim().split("\n").pop() || `the client exited with ${code}`
      if (current.failure) ctx.log.write("warn", "huginn: dictation failed", { failure: current.failure })
      provider.emit("done", { failure: current.failure }, state.owner)
      if (run === current) run = undefined
      set({ state: "off", partial: "", owner: -1 })
      applyIdleDeviceList()
      resolveEnded()
    })
  }

  /** Stops Windows capture (if active) and asks `huginn-ear.py` to finalize cleanly. */
  const stop = async () => {
    const current = run

    if (!current) return
    current.stopping = true
    set({ state: "stopping", partial: "" })

    if (current.directPcm) {
      current.draining = true
      const drained = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          onWinMicStopped = undefined
          resolve()
        }, 600)
        onWinMicStopped = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      try {
        winMic?.stdin?.write("STOP\n")
      } catch {
        onWinMicStopped?.()
      }
      await drained
      current.draining = false
      try {
        current.child.stdin?.end()
      } catch {
        /* ignored */
      }
    } else if (current.pid) {
      wsl(["--exec", "kill", "-INT", String(current.pid)])
    } else {
      current.child.kill()
    }

    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), STOP_WAIT_MS))

    if ((await Promise.race([current.ended, timeout])) === "timeout") {
      if (current.pid) wsl(["--exec", "kill", "-INT", String(current.pid)])
      current.child.kill()
    }
  }

  const provider = ctx.provide(Ear, {
    state: () => state,
    start: (_input, caller) => start(caller.window),
    stop: () => stop(),
    refreshMic: () => refreshMic(),
  })

  startWinMicHelper()

  ctx.onCleanup(() => {
    cleanedUp = true
    const current = run

    if (current?.directPcm) {
      try {
        winMic?.stdin?.write("STOP\n")
      } catch {
        /* ignored */
      }
      try {
        current.child.stdin?.end()
      } catch {
        /* ignored */
      }
    } else if (current?.pid) {
      wsl(["--exec", "kill", "-INT", String(current.pid)])
    }
    current?.child.kill()

    if (winMic) {
      try {
        winMic.stdin?.write("QUIT\n")
        winMic.stdin?.end()
      } catch {
        /* ignored */
      }
      winMic.kill()
      winMic = undefined
    }
  })
}
