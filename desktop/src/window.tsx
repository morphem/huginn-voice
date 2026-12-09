import { createSignal, untrack } from "solid-js"
import { Command, ComposerPill, Style, type ComposerPillTone, type ComposerPillView, type Plugin } from "@opencode/plugin/gui"
import { Ear } from "./contract"
import pillCss from "./pill.css?inline"
import { applyFinal, joinText } from "./text"

const tierTag = (tier: 1 | 2 | 3) =>
  tier === 1 ? "[Tier 1 · Best]" : tier === 2 ? "[Tier 2 · Good]" : "[Tier 3 · Fallback]"

const tierTone = (tier: 1 | 2 | 3): ComposerPillTone | undefined => (tier === 1 ? "success" : undefined)

/**
 * The window side: a color-tiered pill above the prompt box (green = best mic e.g. DJI,
 * blue = secondary e.g. Sonos Ace, grey = fallback laptop mic) and a hotkey start/stop dictation.
 */
export const setup: Plugin.Setup = (ctx) => {
  const ear = ctx.main(Ear)
  const options = (ctx.options ?? {}) as Record<string, unknown>
  const key = typeof options.key === "string" && options.key.trim() ? options.key.trim() : "alt+h"

  ctx.add(Style, pillCss)

  type Target = ReturnType<typeof ctx.screen.current>
  let target: NonNullable<Target>["composer"] | undefined
  let phrases = new Map<number, string>()
  let finals: { old: string; text: string }[] = []
  const [mine, setMine] = createSignal(false)

  const state = () => ear.state()?.state ?? "off"
  const busy = () => state() !== "off"

  const read = () => target?.text() ?? ""
  const write = (text: string) => {
    if (target && text !== untrack(read)) target.setText(text)
  }

  ear.on("phrase", (data) => {
    if (!target) return
    phrases.set(data.id, data.text)
    target.insert(joinText(untrack(read), data.text).slice(untrack(read).length))
  })

  ear.on("final", (data) => {
    const old = data.ids
      .map((id) => phrases.get(id) ?? "")
      .filter(Boolean)
      .join(" ")

    if (old !== data.text) finals.push({ old, text: data.text })
  })

  ear.on("done", (data) => {
    let text = untrack(read)

    for (const final of finals) text = applyFinal(text, final.old, final.text) ?? text
    write(text)
    if (data.failure) ctx.toast.show({ variant: "error", title: "Huginn", description: data.failure })

    phrases = new Map()
    finals = []
    target = undefined
    setMine(false)
  })

  const start = async () => {
    const composer = ctx.screen.current()?.composer

    if (!composer) {
      ctx.toast.show({ title: "Huginn", description: "Open a session first" })
      return
    }

    // A "/huginn" typed to start is a command, not text to keep.
    if (/^\s*\/huginn\s*$/.test(composer.text())) composer.setText("")
    target = composer
    phrases = new Map()
    finals = []
    setMine(true)

    await ear.start().catch((error: unknown) => {
      target = undefined
      setMine(false)
      ctx.toast.show({ variant: "error", title: "Huginn", description: error instanceof Error ? error.message : String(error) })
    })
  }

  const stop = () => void ear.stop().catch(console.error)

  const toggle = () => {
    if (state() === "off") return void start()
    if (mine() && (state() === "listening" || state() === "connecting")) stop()
  }

  ctx.add(
    Command,
    (): Command => ({
      id: "dictate",
      title: "Huginn: dictate / stop",
      description: "Dictate into the prompt (Huginn, your GPU). Again to stop. Nothing is sent: you send the prompt yourself.",
      group: "Huginn",
      section: "prompt",
      keywords: "voice dictation speech microphone",
      bind: key,
      editable: true,
      slash: { name: "huginn" },
      run: () => toggle(),
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "refresh-mic",
      title: "Huginn: refresh microphone",
      description: "Re-scan Windows recording devices and pick the highest-priority microphone (DJI -> Sonos Ace -> Laptop).",
      group: "Huginn",
      section: "prompt",
      keywords: "microphone dji sonos audio refresh",
      run: () => void ear.refreshMic().catch(() => {}),
    }),
  )

  ctx.add(ComposerPill, {
    id: "dictate",
    show: (): ComposerPillView => {
      const s = ear.state()
      const current = s?.state ?? "off"
      const partial = s?.partial ?? ""
      const micLabel = s?.micLabel || "Laptop"
      const micName = s?.micName || micLabel
      const micTier = s?.micTier ?? 3
      const tag = tierTag(micTier)

      if (current === "off") {
        return {
          label: `Huginn · ${micLabel}`,
          icon: "outline-audio",
          tone: tierTone(micTier),
          title: `Huginn · ${micName} ${tag} — ${key}`,
          run: toggle,
        }
      }
      if (!mine()) return { label: "Huginn: busy in another window", icon: "outline-audio", tone: "warning" }
      if (current === "connecting") {
        return {
          label: `Huginn · ${micLabel}: connecting…`,
          icon: "outline-wave-audio",
          tone: "warning",
          title: `Connecting ${micName} ${tag}`,
          run: toggle,
        }
      }
      if (current === "stopping") {
        return {
          label: `Huginn · ${micLabel}: finishing…`,
          icon: "outline-wave-audio",
          tone: "warning",
        }
      }

      return {
        label: partial
          ? `● ${micLabel} · ${partial.length > 42 ? "…" + partial.slice(-42) : partial}`
          : `● ${micLabel} · listening`,
        icon: "outline-wave-audio",
        tone: tierTone(micTier),
        title: `Listening on ${micName} ${tag} — ${key} or click stops`,
        run: toggle,
      }
    },
  })

  return () => {
    if (mine() && busy()) void ear.stop().catch(() => {})
  }
}
