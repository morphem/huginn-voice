export type MicTier = 1 | 2 | 3

export type WinMicDevice = {
  id: number
  name: string
}

export type MicSelection = {
  id: number
  name: string
  label: string
  tier: MicTier
}

export const DEFAULT_MIC_PRIORITY = "DJI,Sonos Ace"

const BUILTIN_HINTS = ["realtek", "intel", "amd", "array", "internal", "built-in", "laptop", "rdpsource", "default"]

export function parsePriority(raw?: string): string[] {
  return (raw ?? DEFAULT_MIC_PRIORITY)
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
}

export function shortMicLabel(name: string, matchedToken = ""): string {
  if (matchedToken.trim()) {
    const first = matchedToken.trim().split(/\s+/)[0]
    return first.length > 12 ? first.slice(0, 12) : first
  }
  const low = (name || "").toLowerCase()
  if (BUILTIN_HINTS.some((hint) => low.includes(hint))) return "Laptop"
  const clean = (name || "").replace(/\s+/g, " ").trim()
  if (!clean) return "Mic"
  return clean.length > 12 ? clean.slice(0, 11).trimEnd() + "…" : clean
}

export function classifyMicName(name: string, priorityCsv = DEFAULT_MIC_PRIORITY): Omit<MicSelection, "id"> {
  const tokens = parsePriority(priorityCsv)
  const low = (name || "").toLowerCase()
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (low.includes(tok.toLowerCase())) {
      return {
        name: name || tok,
        label: shortMicLabel(name, tok),
        tier: i === 0 ? 1 : 2,
      }
    }
  }
  return {
    name: name || "default",
    label: shortMicLabel(name),
    tier: 3,
  }
}

export function selectMic(devices: readonly WinMicDevice[], priorityCsv = DEFAULT_MIC_PRIORITY): MicSelection | undefined {
  if (!devices.length) return undefined
  const tokens = parsePriority(priorityCsv)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    const needle = tok.toLowerCase()
    const match = devices.find((d) => d.name.toLowerCase().includes(needle))
    if (match) {
      return {
        id: match.id,
        name: match.name,
        label: shortMicLabel(match.name, tok),
        tier: i === 0 ? 1 : 2,
      }
    }
  }
  const fallback = devices[0]
  return {
    id: fallback.id,
    name: fallback.name,
    label: shortMicLabel(fallback.name),
    tier: 3,
  }
}
