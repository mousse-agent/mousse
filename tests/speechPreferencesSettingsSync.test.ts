/**
 * Read aloud speed follows the profile's settings (`speech.speed`) in every window: what an agent's voice_settings_set
 * or another window saves reaches this window's preferences, which read aloud reads per chunk; the speed picked here
 * is saved there too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

type Listener = (settings: unknown) => void

function fakeWindow(initial: unknown) {
  const listeners: Listener[] = []
  const saved: unknown[] = []
  const storage = new Map<string, string>()
  const win = {
    addEventListener: () => {},
    mousse: {
      settings: {
        get: vi.fn(async () => initial),
        set: vi.fn(async (partial: unknown) => { saved.push(partial); return {} }),
        onChanged: (cb: Listener) => { listeners.push(cb); return () => {} }
      }
    }
  }
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) }
  }
  return { win, localStorage, storage, listeners, saved, emit: (settings: unknown) => listeners.forEach((cb) => cb(settings)) }
}

async function load(initial: unknown) {
  vi.resetModules()
  const fake = fakeWindow(initial)
  vi.stubGlobal('window', fake.win)
  vi.stubGlobal('localStorage', fake.localStorage)
  const module = await import('../src/renderer/speech/speechPreferences')
  return { ...fake, ...module }
}

describe('read aloud speed follows settings', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('takes the saved speed on load and every later change, in every window', async () => {
    const w = await load({ speech: { speed: 1.5 } })
    expect(w.currentSpeechPreferences().speed).toBe(1)
    await vi.waitFor(() => expect(w.currentSpeechPreferences().speed).toBe(1.5))
    expect(w.listeners).toHaveLength(1)
    w.emit({ speech: { speed: 0.75 } })
    expect(w.currentSpeechPreferences().speed).toBe(0.75)
    // A change with no speech section, or a speed Mousse does not have, leaves it.
    w.emit({ appearance: {} })
    w.emit({ speech: { speed: 3 } })
    expect(w.currentSpeechPreferences().speed).toBe(0.75)
    // Kept in this window's copy too, so a reload starts at it.
    expect([...w.storage.values()].map((value) => JSON.parse(value).speed)).toEqual([0.75])
  })

  it('saves a speed picked in Settings to the profile\'s settings', async () => {
    const w = await load({})
    w.currentSpeechPreferences()
    w.useSpeechPreferences.getState().setSpeed(1.75)
    expect(w.currentSpeechPreferences().speed).toBe(1.75)
    expect(w.saved).toEqual([{ speech: { speed: 1.75 } }])
  })

  it.each([[1.5, [{ speech: { speed: 1.5 } }]], [1, []]] as const)('seeds a speed of %s kept only in this window into settings that have none', async (speed, writes) => {
    vi.resetModules()
    const fake = fakeWindow({})
    vi.stubGlobal('window', fake.win)
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ speed }), setItem: () => {} })
    const module = await import('../src/renderer/speech/speechPreferences')
    module.useSpeechPreferences.getState().syncProfile('p1')
    await vi.waitFor(() => expect(fake.win.mousse.settings.get).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.saved).toEqual(writes)
    expect(module.useSpeechPreferences.getState().preferences.speed).toBe(speed)
  })

  it('works with no settings bridge (tests, a page without the preload)', async () => {
    vi.resetModules()
    vi.stubGlobal('window', { addEventListener: () => {} })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    const module = await import('../src/renderer/speech/speechPreferences')
    module.useSpeechPreferences.getState().setSpeed(1.25)
    expect(module.currentSpeechPreferences().speed).toBe(1.25)
  })
})
