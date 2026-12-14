import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pasteText, undoPaste } from '../src/main/pill/textDelivery'
import { setSystemClipboardForTests, type ClipboardSnapshot, type SystemClipboard } from '../src/main/clipboard/systemClipboard'
import { asText, board, contents, osType, resetBoard } from './fixtures/fakeElectronClipboard'

const { execFile, isTrustedAccessibilityClient, settle } = vi.hoisted(() => ({
  execFile: vi.fn(),
  isTrustedAccessibilityClient: vi.fn(),
  settle: vi.fn(),
}))

// Electron 44's clipboard, faked (tests/fixtures/fakeElectronClipboard.ts); `board.data` is what it holds by type.
vi.mock('electron', async () => {
  const fake = await import('./fixtures/fakeElectronClipboard')
  return {
    app: { isPackaged: false, getAppPath: () => 'checkout' },
    clipboard: fake.fakeClipboard,
    ClipboardItem: fake.FakeClipboardItem,
    systemPreferences: { isTrustedAccessibilityClient },
  }
})
vi.mock('node:child_process', () => ({ execFile }))
vi.mock('node:timers/promises', () => ({ setTimeout: settle }))

const platform = process.platform
const dictated = 'dictated text\nsecond line'
const plainText = () => board.data['text/plain']
/** Every value a caller read off the clipboard, as text. */
const readTexts = () => Promise.all(board.readValues.map(asText))

function platformIs(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  vi.stubEnv('XDG_SESSION_TYPE', undefined)
  platformIs('win32')
  resetBoard({ 'text/plain': 'previous text' })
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
    expect(plainText()).toBe('previous text')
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
    expect(plainText()).toBe(dictated)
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
    expect(plainText()).toBe(dictated)
    expect(settle).not.toHaveBeenCalled()
  })

  it('keeps the text available during Paste, waits, and restores a mixed clipboard', async () => {
    platformIs('darwin')
    const previous = {
      'text/plain': 'https://example.test/',
      'text/html': '<a href="https://example.test/">Link</a>',
      'text/rtf': '{\\rtf1 Link}',
      'image/png': new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], { type: 'image/png' }),
      'electron application/bookmark': { title: 'Link', url: 'https://example.test/' },
    }
    resetBoard({ ...previous, [osType('public.url')]: 'companion', [osType('NSStringPboardType')]: 'companion' })
    const onlyDictated = async () => expect(await contents()).toEqual({ 'text/plain': dictated, [osType('NSStringPboardType')]: 'companion' })
    execFile.mockImplementation(async (_path, _args, _options, done) => {
      await onlyDictated()
      done(null, 'sent 42:123:456\n')
    })
    settle.mockImplementation(onlyDictated)
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(settle.mock.calls[0]?.[0]).toBeGreaterThan(0)
    expect(await contents()).toEqual(await contents(previous))
  })

  it('allows a slow Paste read and returns the transcript even after restoration', async () => {
    let received: unknown
    settle.mockImplementation(async (milliseconds: number) => {
      if (milliseconds >= 250) received = plainText()
    })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restored', text: dictated })
    expect(received).toBe(dictated)
    expect(plainText()).toBe('previous text')
  })

  it('restores an empty clipboard and serializes successive pastes', async () => {
    resetBoard()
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
    expect(plainText()).toBe(dictated)
    finishPaste()
    const firstResult = await first
    expect(firstResult).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(await second).toMatchObject({ status: 'sent', clipboard: 'restored' })
    expect(board.data).toEqual({})
    if (firstResult.status === 'sent') {
      expect(await undoPaste(firstResult.undo)).toMatchObject({ status: 'refused', reason: 'expired-undo' })
    }
  })

  it('leaves a newer copy alone even if it has the same plain text', async () => {
    const copied = { 'text/plain': dictated, 'text/html': '<p>Copied later</p>' }
    settle.mockImplementation(async () => { board.data = { ...copied } })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'changed' })
    expect(board.data).toEqual(copied)
  })

  it('skips the snapshot when Electron cannot round-trip a format', async () => {
    board.data['application/x-other-app'] = 'theirs'
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-skipped' })
    expect(plainText()).toBe(dictated)
    expect(await readTexts()).not.toContain('previous text')
  })

  it.each([
    'ExcludeClipboardContentFromMonitorProcessing',
    'CanIncludeInClipboardHistory',
    'CanUploadToCloudClipboard',
  ])('skips the snapshot when a Windows clipboard has the hidden %s marker', async (marker) => {
    resetBoard({ 'text/plain': 'private clipboard text', [osType(marker)]: new Blob([new Uint8Array(4)]) })
    expect(await pasteText(dictated)).toMatchObject({ status: 'sent', clipboard: 'restore-skipped' })
    expect(plainText()).toBe(dictated)
    expect(await readTexts()).not.toContain('private clipboard text')
  })

  it('reports a clipboard write failure without sending Paste', async () => {
    board.writeError = new Error('locked')
    expect(await pasteText(dictated)).toEqual({ status: 'failed', reason: 'clipboard-write-failed', text: dictated })
    expect(plainText()).toBe('previous text')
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
    expect(plainText()).toBe('previous text')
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
