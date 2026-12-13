import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel)
  }
}))

const { startWhatsNew, WhatsNew, whatsNewFile } = await import('../../src/main/changelog/whatsNew')
const { decideWhatsNew, releasesSince, WHATS_NEW_IPC } = await import('../../src/shared/changelog')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'whats-new-'))
  handlers.clear()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const seenFile = () => join(dir, 'whats-new.json')
const readSeen = () => JSON.parse(readFileSync(seenFile(), 'utf8')) as { seen?: string }
/** One launch of `current`, as main starts it, answering through the registered handlers. */
function launch(current: string) {
  startWhatsNew({ userData: dir, current, packaged: true })
  return {
    get: () => handlers.get(WHATS_NEW_IPC.get)!({}),
    dismiss: () => handlers.get(WHATS_NEW_IPC.dismiss)!({})
  }
}

describe('when "What\'s new" shows', () => {
  // seen: the version whose changes were last shown; installedFrom: the version an in-app update replaced.
  it.each([
    { name: 'fresh install', input: { current: '0.2.1' }, show: undefined, remember: '0.2.1' },
    { name: 'update to a newer stable', input: { seen: '0.2.0', current: '0.2.1' }, show: { since: '0.2.0', current: '0.2.1' } },
    { name: 'update to a newer nightly', input: { seen: '0.2.1-nightly.20261212.278', current: '0.2.1-nightly.20261213.280' }, show: { since: '0.2.1-nightly.20261212.278', current: '0.2.1-nightly.20261213.280' } },
    { name: 'nightly to its stable', input: { seen: '0.2.1-nightly.20261213.280', current: '0.2.1' }, show: { since: '0.2.1-nightly.20261213.280', current: '0.2.1' } },
    { name: 'same version reopened', input: { seen: '0.2.1', current: '0.2.1' }, show: undefined },
    { name: 'downgrade', input: { seen: '0.2.1', current: '0.2.0' }, show: undefined },
    { name: 'stable to an older nightly', input: { seen: '0.2.1', current: '0.2.1-nightly.20261213.280' }, show: undefined },
    { name: 'first run after an in-app update from a version without this', input: { installedFrom: '0.2.0', current: '0.2.1' }, show: { since: '0.2.0', current: '0.2.1' }, remember: '0.2.0' },
    { name: 'installed-from record that is not older', input: { installedFrom: '0.2.1', current: '0.2.1' }, show: undefined, remember: '0.2.1' },
    { name: 'unreadable seen version', input: { seen: 'garbage', current: '0.2.1' }, show: undefined, remember: '0.2.1' },
    { name: 'development build', input: { current: '0.0.0-dev' }, show: undefined }
  ])('$name', ({ input, show, remember }) => {
    const decision = decideWhatsNew(input)
    expect(decision.show).toEqual(show)
    expect(decision.remember).toBe(remember)
  })
})

describe('the record across launches', () => {
  it('a fresh install shows nothing and remembers its version', async () => {
    expect(await launch('0.2.1').get()).toBeNull()
    expect(readSeen()).toEqual({ seen: '0.2.1' })
  })

  it('an update shows once; after closing, the same version never shows it again', async () => {
    writeFileSync(seenFile(), JSON.stringify({ seen: '0.2.0' }))
    const first = launch('0.2.1')
    expect(await first.get()).toEqual({ since: '0.2.0', current: '0.2.1' })
    await first.dismiss()
    expect(await first.get()).toBeNull()
    expect(readSeen()).toEqual({ seen: '0.2.1' })
    expect(await launch('0.2.1').get()).toBeNull()
  })

  it('quitting without closing it shows it again next launch', async () => {
    writeFileSync(seenFile(), JSON.stringify({ seen: '0.2.0' }))
    expect(await launch('0.2.1').get()).not.toBeNull()
    expect(await launch('0.2.1').get()).toEqual({ since: '0.2.0', current: '0.2.1' })
  })

  it('a downgrade keeps the newer version, so going back up does not show it again', async () => {
    writeFileSync(seenFile(), JSON.stringify({ seen: '0.2.1' }))
    expect(await launch('0.2.0').get()).toBeNull()
    expect(readSeen()).toEqual({ seen: '0.2.1' })
    expect(await launch('0.2.1').get()).toBeNull()
  })

  it('reads the version an in-app update replaced, which the updater clears on start', async () => {
    writeFileSync(join(dir, 'updates.json'), JSON.stringify({ install: { from: '0.2.0', to: '0.2.1', at: 1 } }))
    expect(await launch('0.2.1').get()).toEqual({ since: '0.2.0', current: '0.2.1' })
    // Remembered at once: the next launch still knows where the changes start, even without updates.json.
    expect(readSeen()).toEqual({ seen: '0.2.0' })
    rmSync(join(dir, 'updates.json'))
    expect(await launch('0.2.1').get()).toEqual({ since: '0.2.0', current: '0.2.1' })
  })

  it('an install that did not apply is not an update', async () => {
    writeFileSync(join(dir, 'updates.json'), JSON.stringify({ install: { from: '0.2.0', to: '0.2.1', at: 1 } }))
    expect(await launch('0.2.0').get()).toBeNull()
  })

  it('a development build neither shows nor records anything, so the installed app keeps its record', () => {
    writeFileSync(seenFile(), JSON.stringify({ seen: '0.2.1-nightly.20261213.280' }))
    expect(startWhatsNew({ userData: dir, current: '0.2.1', packaged: false })).toBeNull()
    expect(handlers.has(WHATS_NEW_IPC.get)).toBe(false)
    expect(readSeen()).toEqual({ seen: '0.2.1-nightly.20261213.280' })
  })

  it('a write that fails (full disk) keeps the old record whole and never throws', () => {
    writeFileSync(seenFile(), JSON.stringify({ seen: '0.2.0' }))
    const store = whatsNewFile(seenFile())
    const failing = { read: store.read, write: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }) } }
    const whatsNew = new WhatsNew({ store: failing, current: '0.2.1' })
    expect(() => whatsNew.dismiss()).not.toThrow()
    expect(readSeen()).toEqual({ seen: '0.2.0' })
    expect(new WhatsNew({ store, current: '0.2.1' }).get()).toEqual({ since: '0.2.0', current: '0.2.1' })
  })

  it('writes through a temp file and leaves none behind', () => {
    whatsNewFile(seenFile()).write({ seen: '0.2.1' })
    expect(readSeen()).toEqual({ seen: '0.2.1' })
    expect(readdirSync(dir)).toEqual(['whats-new.json'])
  })
})

describe('releasesSince', () => {
  const changelog = ['0.2.2', '0.2.1', '0.2.1-nightly.20261213.280', '0.2.0', '0.1.5'].map((version) => ({ version, items: ['x'] }))
  it('lists every skipped version up to the running one, newest first', () => {
    expect(releasesSince(changelog, '0.1.5', '0.2.1').map((r) => r.version)).toEqual(['0.2.1', '0.2.1-nightly.20261213.280', '0.2.0'])
  })
})
