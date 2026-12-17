import { describe, expect, test } from "bun:test"
import { classifyMicName, selectMic } from "../gui/mic"

describe("microphone priority selection", () => {
  const laptop = { id: 0, name: "Microphone Array (2- Realtek(R)" }
  const sonos = { id: 1, name: "Headset (Sonos Ace Hands-Free A" }
  const dji = { id: 2, name: "Microphone (DJI MIC MINI)" }

  test("prefers DJI (tier 1 green) over Sonos Ace and laptop", () => {
    const picked = selectMic([laptop, sonos, dji])
    expect(picked).toEqual({ id: 2, name: dji.name, label: "DJI", tier: 1 })
  })

  test("picks Sonos Ace (tier 2 blue) when DJI is absent", () => {
    const picked = selectMic([laptop, sonos])
    expect(picked).toEqual({ id: 1, name: sonos.name, label: "Sonos", tier: 2 })
  })

  test("falls back to device 0 Laptop (tier 3 grey) when neither DJI nor Sonos is connected", () => {
    const picked = selectMic([laptop])
    expect(picked).toEqual({ id: 0, name: laptop.name, label: "Laptop", tier: 3 })
  })

  test("supports custom priority order and empty lists", () => {
    expect(selectMic([])).toBeUndefined()
    const picked = selectMic([laptop, sonos, dji], "Sonos Ace,DJI")
    expect(picked?.label).toBe("Sonos")
    expect(picked?.tier).toBe(1)
    expect(classifyMicName("Microphone Array (Intel Smart").label).toBe("Laptop")
  })
})
