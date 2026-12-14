import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Data, NativeImage } from 'electron'
import { pasteText, undoPaste } from '../src/main/pill/textDelivery'
import { setSystemClipboardForTests, type ClipboardSnapshot, type SystemClipboard } from '../src/main/clipboard/systemClipboard'

const { clipboard, execFile, isTrustedAccessibilityClient, settle } = vi.hoisted(() => ({
  clipboard: {
    availableFormats: vi.fn(),
    clear: vi.fn(),
    has: vi.fn(),
    readBookmark: vi.fn(),
    readHTML: vi.fn(),
    readImage: vi.fn(),
    readRTF: vi.fn(),
    readText: vi.fn(),
    write: vi.fn(),
    writeText: vi.fn(),
  },
  execFile: vi.fn(),
  isTrustedAccessibilityClient: vi.fn(),
  settle: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => 'checkout' },
  clipboard,
  systemPreferences: { isTrustedAccessibilityClient },
}))
vi.mock('node:child_process', () => ({ execFile }))
vi.mock('node:timers/promises', () => ({ setTimeout: settle }))

const platform = process.platform
const dictated = 'dictated text\nsecond line'
const formatProperties = [
  ['text/plain', 'text'],
  ['text/html', 'html'],
  ['text/rtf', 'rtf'],
  ['image/png', 'image'],
  ['text/uri-list', 'bookmark'],
] as const
let data: Data
let extraFormats: string[]
let hiddenFormats: string[]

function platformIs(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  vi.stubEnv('XDG_SESSION_TYPE', undefined)
  platformIs('win32')
  data = { text: 'previous text' }
  extraFormats = []
  hiddenFormats = []
  clipboard.availableFormats.mockImplementation(() => [
    ...formatProperties.filter(([, property]) => data[property] !== undefined).map(([format]) => format),
    ...extraFormats,
  ])
  clipboard.has.mockImplementation((format) => hiddenFormats.includes(format) ||
    (data.bookmark !== undefined && ['public.url', 'UniformResourceLocatorW'].includes(format)))
  clipboard.readBookmark.mockImplementation(() => ({ title: data.bookmark, url: data.text }))
  clipboard.readHTML.mockImplementation(() => data.html)
  clipboard.readImage.mockImplementation(() => data.image)
  clipboard.readRTF.mockImplementation(() => data.rtf)
  clipboard.readText.mockImplementation(() => data.text ?? '')
  clipboard.write.mockImplementation((value: Data) => {
    data = value
    extraFormats = []
    hiddenFormats = []
  })
  clipboard.clear.mockImplementation(() => clipboard.write({}))
  clipboard.writeText.mockImplementation((text: string) => clipboard.write({ text }))
  execFile.mockImplementation((_path, _args, _options, done) => done(null, 'sent 42:123:456\n'))
  isTrustedAccessibilityClient.mockReturnValue(true)
  settle.mockResolvedValue(undefined)
})

afterEach(() => {
  platformIs(platform)
  vi.unstubAllEnvs()
})

describe('pill text delivery', () => {
  it.each([
    { name: 'macOS with Accessibility', os: 'darwin', helper: 'mousse-input' },
    { name: 'Windows', os: 'win32', helper: 'mousse-input.exe' },
    { name: 'Linux X11', os: 'linux', helper: 'mousse-input' },
  ] as const)('sends Paste through the helper on $name', async ({ os, helper }) => {
    platformIs(os)
    const result = await pasteText(dictated)
    expect(result).toMatchObject({ status: 'sent', clipboard: 'restored' })
    const [path, args, options] = execFile.mock.calls[0]
    expect(path.split(/[\\/]/).slice(-4)).toEqual(['input-helper', 'target', 'release', helper])
    expect(args).toEqual(['paste'])
    expect(options).toMatchObject({ windowsHide: true })
    if (os === 'darwin') expect(isTrustedAccessibilityClient).toHaveBeenCalledWith(false)
  })

  it.each([
    { name: 'macOS without Accessibility', os: 'darwin', env: undefined, reason: 'accessibility' },
    { name: 'Linux with a Wayland display and Xwayland', os: 'linux', env: 'WAYLAND_DISPLAY', reason: 'wayland' },
    { name: 'Linux with only the session type set', os: 'linux', env: 'XDG_SESSION_TYPE', reason: 'wayland' },
    { name: 'another operating system', os: 'freebsd', env: undefined, reason: 'unsupported-platform' },
  ] as const)('leaves dictation on the clipboard on $name', async ({ os, env, reason }) => {
    platformIs(os)
    isTrustedAccessibilityClient.mockReturnValue(false)
    if (env) vi.stubEnv(env, env === 'WAYLAND_DISPLAY' ? 'wayland-0' : 'wayland')
    vi.stubEnv('DISPLAY', ':0')
    const result = await pasteText(dictated)
    expect(result).toMatchObject({ status: 'copied', reason })
    if (os === 'darwin') expect(result).toHaveProperty('openSettings', expect.stringContaining('Privacy_Accessibility'))
    expect(data.text).toBe(dictated)
    expect(execFile).not.toHaveBeenCalled()
  })

  it.each([
    { stdout: '', error: { code: 'ENOENT' }, reason: 'helper-missing' },
    { stdout: '', error: { code: 1 }, reason: 'input-unavailable' },
    { stdout: 'refused elevated-window\n', error: null, reason: 'elevated-window' },
    { stdout: 'refused modifiers-held\n', error: null, reason: 'modifiers-held' },
    { stdout: 'refused no-target\n', error: null, reason: 'no-target' },
  ])('keeps dictation available when key delivery returns $reason', async ({ stdout, error, reason }) => {
    execFile.mockImplementation((_path, _args, _options, done) => done(error, stdout))
    expect(await pasteText(dictated)).toEqual({ status: 'copied', reason, text: dictated })
    expect(data.text).toBe(dictated)
    expect(settle).not.toHaveBeenCalled()
  })

  it('keeps the text available during Paste, waits, and restores a mixed clipboard', async () => {
    const previous = {
      text: 'https://example.test/',
      html: '<a href="https://example.test/">Link</a>',
      rtf: '{\\rtf1 Link}',
      image: { isEmpty: () => false } as NativeImage,
      bookmark: 'Link',
    }
    data = previous
    execFile.mockImplementation((_path, _args, _options, done) => {
      expect(data).toEqual({ text: dictated })
      done(null, 'sent 42:123:456\n')
    })
    settle.mockImplementation(async () => expect(data).toEqual({ text: dictated }))
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(settle.mock.calls[0]?.[0]).toBeGreaterThan(0)
    expect(data).toEqual(previous)
  })

  it('allows a slow Paste read and returns the transcript even after restoration', async () => {
    let received: string | undefined
    settle.mockImplementation(async (milliseconds: number) => {
      if (milliseconds >= 250) received = data.text
    })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restored', text: dictated })
    expect(received).toBe(dictated)
    expect(data.text).toBe('previous text')
  })

  it('restores an empty clipboard and serializes successive pastes', async () => {
    data = {}
    let finishPaste!: () => void
    let startSettling!: () => void
    const settling = new Promise<void>((resolve) => { startSettling = resolve })
    settle.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishPaste = resolve
      startSettling()
    }))
    const first = pasteText(dictated)
    await settling
    const second = pasteText('later dictation')
    expect(data.text).toBe(dictated)
    finishPaste()
    const firstResult = await first
    expect(firstResult).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(await second).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(data).toEqual({})
    if (firstResult.status === 'sent') {
      expect(await undoPaste(firstResult.undo)).toMatchObject({ status: 'refused', reason: 'expired-undo' })
    }
  })

  it('leaves a newer copy alone even if it has the same plain text', async () => {
    const copied = { text: dictated, html: '<p>Copied later</p>' }
    settle.mockImplementation(async () => { data = copied })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'changed' })
    expect(data).toEqual(copied)
  })

  it('skips the snapshot when Electron cannot round-trip a format', async () => {
    extraFormats = ['application/x-other-app']
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-skipped' })
    expect(data.text).toBe(dictated)
    expect(clipboard.readText.mock.results.map(({ value }) => value)).not.toContain('previous text')
  })

  it.each([
    'ExcludeClipboardContentFromMonitorProcessing',
    'CanIncludeInClipboardHistory',
    'CanUploadToCloudClipboard',
  ])('skips the snapshot when a Windows clipboard has the hidden %s marker', async (marker) => {
    data = { text: 'private clipboard text' }
    hiddenFormats = [marker]
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-skipped' })
    expect(data.text).toBe(dictated)
    expect(clipboard.readText.mock.results.map(({ value }) => value)).not.toContain('private clipboard text')
  })

  it('reports a clipboard write failure without sending Paste', async () => {
    clipboard.writeText.mockImplementation(() => { throw new Error('locked') })
    expect(await pasteText(dictated)).toEqual({ status: 'failed', reason: 'clipboard-write-failed', text: dictated })
    expect(data.text).toBe('previous text')
    expect(execFile).not.toHaveBeenCalled()
  })

  it('passes the original target to Undo and consumes the handle after sending it', async () => {
    const paste = await pasteText(dictated)
    if (paste.status !== 'sent') throw new Error('Paste failed')
    execFile.mockImplementationOnce((_path, _args, _options, done) => done(null, 'refused target-changed\n'))
    expect(await undoPaste(paste.undo)).toMatchObject({ status: 'refused', reason: 'target-changed' })
    expect(await undoPaste(paste.undo)).toEqual({ status: 'sent' })
    expect(await undoPaste(paste.undo)).toMatchObject({ status: 'refused', reason: 'expired-undo' })
    expect(execFile.mock.calls.slice(1).map(([, args]) => args)).toEqual([
      ['undo', '42:123:456'],
      ['undo', '42:123:456'],
    ])
    expect(data.text).toBe('previous text')
  })
})

/** A clipboard module whose steps a test can fail or delay; it holds plain text only. */
function fakeClipboard(overrides: Partial<SystemClipboard> = {}) {
  const state = { text: 'previous text' }
  const fake: SystemClipboard = {
    writeText: vi.fn(async (text: string) => { state.text = text }),
    snapshot: vi.fn(async () => ({ kept: state.text }) as unknown as ClipboardSnapshot),
    restore: vi.fn(async (snapshot: ClipboardSnapshot) => { state.text = (snapshot as unknown as { kept: string }).kept }),
    stillOurText: vi.fn(async (text: string) => state.text === text),
    readOriginalImage: vi.fn(async () => null),
    writePng: vi.fn(async () => true),
    clear: vi.fn(async () => { state.text = '' }),
    ...overrides,
  }
  setSystemClipboardForTests(fake)
  return { fake, state }
}

describe('pill text delivery through the clipboard module', () => {
  afterEach(() => setSystemClipboardForTests())

  it('restores the clipboard it kept once Paste has settled', async () => {
    const { fake, state } = fakeClipboard()
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(execFile).toHaveBeenCalled()
    expect(state.text).toBe('previous text')
    expect(fake.restore).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['cannot be kept whole', { snapshot: async () => undefined }],
    ['fails to be read', { snapshot: async () => { throw new Error('busy') } }],
  ] as const)('still pastes, and leaves the clipboard, when it %s', async (_what, overrides) => {
    const { fake, state } = fakeClipboard(overrides)
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-skipped' })
    expect(execFile).toHaveBeenCalled()
    expect(fake.restore).not.toHaveBeenCalled()
    expect(state.text).toBe(dictated)
  })

  it('leaves a copy the person made while Paste was settling', async () => {
    const { fake, state } = fakeClipboard()
    settle.mockImplementation(async () => { state.text = 'their new copy' })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'changed' })
    expect(fake.restore).not.toHaveBeenCalled()
    expect(state.text).toBe('their new copy')
  })

  it('reports a restore that fails', async () => {
    fakeClipboard({ restore: () => new Promise((_resolve, reject) => setImmediate(() => reject(new Error('locked')))) })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-failed' })
  })

  it('reports a write that fails, without sending Paste', async () => {
    fakeClipboard({ writeText: async () => { throw new Error('locked') } })
    expect(await pasteText(dictated)).toEqual({ status: 'failed', reason: 'clipboard-write-failed', text: dictated })
    expect(execFile).not.toHaveBeenCalled()
  })
})
