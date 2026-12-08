/**
 * Networking on a computer whose network key can't be opened: the system keyring is locked, or the service reached
 * the wrong one (a Linux service started with only part of the desktop's variables). The profile keeps its own
 * network, so the engine must not call it another computer's; it says the key can't be opened and starts by itself
 * once the key opens. One real profile; the key store's answer is scripted, the rest is production code.
 *
 * Rows:
 * - key locked → the start is refused with `keystore_locked` and the keyring text, never the non-keeper one;
 * - the switch shows that text;
 * - the keyring is asked again on each try (`unlock`), and the engine starts once it answers, with no window action;
 * - the switch turned off → no more tries.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

// Read once, at the engine's first start: short waits so the retry runs within the test.
process.env.MOUSSE_NET_ENGINE_KEY_RETRY_FIRST_MS = '50'
process.env.MOUSSE_NET_ENGINE_KEY_RETRY_MAX_MS = '200'

const { MousseMainService } = await import('../../src/mms/MousseMainService')
const { KEY_LOCKED_MESSAGE, NON_KEEPER_MESSAGE } = await import('../../src/mms/netEngine/NetEngineService')
const { HelperNotInBuild } = await import('../../src/mms/netEngine/helper/supervisor')
const { NetError } = await import('../../src/shared/net/errors')

const cleanups: Array<() => void | Promise<void>> = []
afterAll(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

async function keeperProfile() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'engine-key-')))
  const mms = await MousseMainService.create({ homeDir: home, repoRoot: home, headless: true, requireOwnership: false })
  cleanups.push(
    () => rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }),
    () => mms.stop()
  )
  // No helper process: the engine's start is what is under test.
  mms.netEngine.launcher = () => Promise.reject(new HelperNotInBuild())
  // The first start makes this profile's own network (it keeps it), then networking stops.
  await mms.netEngine.enable()
  expect(mms.net.runtime().identity.isKeeper()).toBe(true)
  await mms.netEngine.stop()
  // The keyring stops answering: the store reads as locked, and unlocking it fails until it answers again.
  const keys = mms.net.runtime().keys
  const state = keys.state.bind(keys)
  const keyring = { open: false, asked: 0 }
  keys.state = () => (keyring.open ? state() : 'locked')
  keys.unlock = async () => {
    keyring.asked++
    if (!keyring.open) throw new NetError('keystore_locked')
  }
  return { mms, keyring }
}

describe('networking whose network key cannot be opened', () => {
  it('says the keyring is locked, not that another computer manages the network, and starts once it opens', async () => {
    const { mms, keyring } = await keeperProfile()

    const refused = await mms.netEngine.startHelper().then(() => undefined, (error: unknown) => error)
    expect(refused).toMatchObject({ code: 'keystore_locked', message: KEY_LOCKED_MESSAGE })
    expect((refused as Error).message).not.toBe(NON_KEEPER_MESSAGE)
    expect(mms.netEngine.on()).toBe(false)
    expect(mms.netEngine.status().helper).toMatchObject({ state: 'failed', text: KEY_LOCKED_MESSAGE })

    // Tried again by itself, asking the keyring each time.
    await vi.waitFor(() => expect(keyring.asked).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
    expect(mms.netEngine.on()).toBe(false)

    keyring.open = true
    await vi.waitFor(() => expect(mms.netEngine.on()).toBe(true), { timeout: 10_000 })
    expect(mms.netEngine.status().helper.text).not.toBe(KEY_LOCKED_MESSAGE)
    await mms.netEngine.stop()
  }, 60_000)

  it('turned on in a window while the key is locked: says so, and starts once the key opens', async () => {
    const { mms, keyring } = await keeperProfile()
    await mms.netEngine.disable()
    await expect(mms.netEngine.switchOn()).rejects.toMatchObject({ code: 'keystore_locked', message: KEY_LOCKED_MESSAGE })
    expect(mms.netEngine.status()).toMatchObject({ enabled: true, helper: { state: 'failed', text: KEY_LOCKED_MESSAGE } })
    keyring.open = true
    await vi.waitFor(() => expect(mms.netEngine.on()).toBe(true), { timeout: 10_000 })
    await mms.netEngine.stop()
  }, 60_000)

  it('stops trying once the switch is turned off', async () => {
    const { mms, keyring } = await keeperProfile()
    await expect(mms.netEngine.startHelper()).rejects.toMatchObject({ code: 'keystore_locked' })
    await mms.netEngine.disable()
    const asked = keyring.asked
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(keyring.asked).toBe(asked)
    expect(mms.netEngine.on()).toBe(false)
  }, 60_000)
})
