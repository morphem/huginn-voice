import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"

/** The dictation client's state, shared by every window. */
export const EarState = Schema.Struct({
  state: Schema.Literals(["off", "connecting", "listening", "stopping"]),
  /** Preview of the phrase being spoken; not kept. */
  partial: Schema.String,
  /** The window that started the session, or -1. Phrases go only to it. */
  owner: Schema.Number,
  /** Short label of the preferred/active microphone (e.g. "DJI", "Sonos", "Laptop"). */
  micLabel: Schema.String,
  /** Full Windows recording device name, for the tooltip. */
  micName: Schema.String,
  /** Visual quality tier: 1 = best (green), 2 = good (blue), 3 = fallback (grey). */
  micTier: Schema.Literals([1, 2, 3]),
})

export type EarState = typeof EarState.Type

/**
 * The bridge between the main process, which manages Windows direct microphone capture + WSL dictation,
 * and the windows, which display the color-tiered Huginn pill and write text into the prompt box.
 */
export const Ear = Ipc.define({
  id: "huginn-voice.ear",
  state: EarState,
  methods: {
    start: {},
    stop: {},
    refreshMic: {},
  },
  events: {
    phrase: Schema.Struct({ id: Schema.Number, text: Schema.String }),
    final: Schema.Struct({ ids: Schema.Array(Schema.Number), text: Schema.String }),
    done: Schema.Struct({ failure: Schema.String }),
  },
})
