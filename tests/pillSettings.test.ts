import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { asSettingsPartial } from '../src/mms/protocol/validators'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { DEFAULT_PILL_SETTINGS } from '../src/shared/pill'

describe('pill settings on an existing profile', () => {
  let home: string
  let confPath: string
  const open = () => new SettingsStore(MousseConfigStore.load(home))

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-pill-settings-'))
    confPath = join(home, 'mousse.conf')
  })

  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('reads a profile written before the pill without adding settings or rewriting the file', () => {
    open().set({ shortcuts: { 'thread.next': null } })
    const original = readFileSync(confPath, 'utf8')
    const { settings } = JSON.parse(original)
    expect(settings).not.toHaveProperty('pill')
    const reopened = open().get()
    expect(reopened).toMatchObject({ shortcuts: { 'thread.next': null } })
    expect(reopened).not.toHaveProperty('pill')
    expect(readFileSync(confPath, 'utf8')).toBe(original)
    expect(reopened.pill?.enabled ?? DEFAULT_PILL_SETTINGS.enabled).toBe(false)
    expect(reopened.pill?.toastSeconds ?? DEFAULT_PILL_SETTINGS.toastSeconds).toBe(8)
    expect(reopened.pill?.voice?.endOfTurnMs ?? DEFAULT_PILL_SETTINGS.voice.endOfTurnMs).toBe(800)
  })

  it('keeps nested changes after saving through the daemon and reloading', async () => {
    const settings = open()
    const ctx = { mms: { settings } } as HandlerContext
    const save = (partial: Record<string, unknown>) => dispatchMethod(ctx, 'settings.set', { partial })
    const first = {
      enabled: true,
      botId: 'my-bot',
      size: 'large',
      restOpacity: 0.6,
      toastSeconds: 15,
      position: { extended: { x: -100, y: 20 } },
      voice: { endOfTurnMs: 500 },
      meeting: { sources: ['microphone', 'computerAudio'] }
    }
    await save({ pill: first })
    await save({ pill: { botId: null, position: { laptop: { x: 40, y: 50 } }, voice: { interruptByVoice: true } } })
    await expect(save({ pill: { enabled: false, voice: { endOfTurnMs: 499 } } })).rejects.toThrow('partial.pill.voice.endOfTurnMs')

    expect(open().get()).toMatchObject({
      pill: {
        ...first,
        botId: null,
        position: { ...first.position, laptop: { x: 40, y: 50 } },
        voice: { endOfTurnMs: 500, interruptByVoice: true }
      }
    })
  })

  it('keeps desktop shortcut overrides through an old build’s app shortcut rewrite and resets them independently', async () => {
    const settings = open()
    const ctx = { mms: { settings } } as HandlerContext
    const desktop = { 'pill.meetingNotes': 'CommandOrControl+Alt+M', 'pill.quickChat': null }
    const inApp = { 'thread.next': null }
    await dispatchMethod(ctx, 'settings.set', { partial: { pill: { shortcuts: desktop }, shortcuts: inApp } })

    // Before the pill, an unrelated save replaces the app map with only the older build's known commands.
    const config = MousseConfigStore.load(home)
    config.applySettingsPatch({ profile: { username: 'Downgraded' }, shortcuts: inApp })
    const persisted = MousseConfigStore.load(home).getSettingsSection()
    expect(persisted.shortcuts).toEqual(inApp)
    expect(persisted.pill?.shortcuts).toEqual(desktop)

    const reopened = open()
    expect(reopened.get().pill?.shortcuts).toEqual(desktop)
    reopened.set({ pill: { shortcuts: { 'pill.meetingNotes': null } } })
    expect(open().get().pill?.shortcuts).toEqual({ 'pill.quickChat': null })
    const reset = MousseConfigStore.load(home).getSettingsSection()
    expect(reset.shortcuts).toEqual(inApp)
    expect(reset.pill?.shortcuts).toEqual({ 'pill.quickChat': null })
  })

  it('ignores invalid fields in a hand-edited profile and keeps valid siblings', () => {
    open()
    const config = JSON.parse(readFileSync(confPath, 'utf8'))
    config.settings.pill = { enabled: 'yes', restOpacity: 0, voice: { endOfTurnMs: 1500, interruptByVoice: 'yes' } }
    writeFileSync(confPath, JSON.stringify(config), 'utf8')
    expect(open().get().pill).toEqual({ voice: { endOfTurnMs: 1500 } })
  })

  it('refuses invalid shortcut updates without erasing a saved desktop override', async () => {
    const ctx = { mms: { settings: open() } } as HandlerContext
    const save = (binding: unknown) => dispatchMethod(ctx, 'settings.set', {
      partial: { pill: { shortcuts: { 'pill.meetingNotes': binding } } }
    })
    await save('CommandOrControl+Alt+M')
    const before = readFileSync(confPath, 'utf8')

    for (const invalid of [42, 'Ctrl+', 'CommandOrControl+C']) {
      await expect(save(invalid)).rejects.toThrow('partial.pill.shortcuts.pill.meetingNotes')
      expect(readFileSync(confPath, 'utf8')).toBe(before)
    }
    await save(null)
    expect(open().get().pill?.shortcuts).toEqual({})
  })
})

describe('pill settings validation', () => {
  it.each([
    [null, 'pill'],
    [{ enabled: 'yes' }, 'pill.enabled'],
    [{ botId: '' }, 'pill.botId'],
    [{ size: 'huge' }, 'pill.size'],
    [{ restOpacity: 1.1 }, 'pill.restOpacity'],
    [{ toastSeconds: 0 }, 'pill.toastSeconds'],
    [{ position: { extended: { x: 5 } } }, 'pill.position.extended'],
    [{ position: { extended: { x: 5, y: 0.5 } } }, 'pill.position.extended'],
    [{ voice: { endOfTurnMs: 1501 } }, 'pill.voice.endOfTurnMs'],
    [{ voice: { interruptByVoice: 1 } }, 'pill.voice.interruptByVoice'],
    [{ voice: { processingCues: 'off' } }, 'pill.voice.processingCues'],
    [{ meeting: { sources: [] } }, 'pill.meeting.sources'],
    [{ meeting: { sources: ['microphone', 'microphone'] } }, 'pill.meeting.sources'],
    [{ meeting: { sources: ['unknown'] } }, 'pill.meeting.sources'],
    [{ voice: { unknown: true } }, 'pill.voice.unknown']
  ])('refuses %j at %s', (pill, path) => {
    expect(() => asSettingsPartial({ pill })).toThrow(`partial.${path}`)
  })
})
