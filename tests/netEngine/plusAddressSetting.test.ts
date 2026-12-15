/**
 * Labs → Advanced → Mousse ID address, through the Settings window's daemon call (`netEngine.plusAddress`): a
 * saved address restarts this profile's helper with `MOUSSE_NET_PLUS_URL` set to it and keeps its pairings; a cleared
 * one restarts it with today's address; one the helper would refuse changes nothing; and while the service's
 * environment sets the variable, that wins and the setting can't change.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { helperEnv } from '../../src/mms/netEngine/helper/process'
import { PLUS_URL_VARIABLE } from '../../src/mms/netEngine/plusAddress'
import { eventually, Fabric, type Computer } from './checks/harness'

describe('the Plus address set in Labs', () => {
  const fabric = new Fabric()
  let a: Computer, b: Computer
  /** The environment each start of a's helper got, in order. */
  const starts: NodeJS.ProcessEnv[] = []
  /** a's helpers launched and not yet exited; each launch records how many were still live. */
  let live = 0
  const liveAtLaunch: number[] = []
  /** While a test holds it, a stopped helper's exit is not reported. */
  let exitHeld: Promise<void> = Promise.resolve()
  const before = process.env[PLUS_URL_VARIABLE]
  beforeAll(async () => {
    delete process.env[PLUS_URL_VARIABLE]
    a = await fabric.computer('a')
    b = await fabric.computer('b')
    await fabric.pair(a, b)
    const launch = a.mms.netEngine.launcher!
    a.mms.netEngine.launcher = async (env) => {
      starts.push(env)
      liveAtLaunch.push(live++)
      const launched = await launch(env)
      const exited = launched.exited.then(async (end) => {
        live--
        await exitHeld
        return end
      })
      return { ...launched, exited }
    }
    // Every helper from here on is one the wrap saw start.
    const first = engine().currentHelper()
    await engine().restartHelper()
    await restarted(first)
    starts.length = 0
    liveAtLaunch.length = 0
    live = 1
  }, 120_000)
  afterAll(async () => {
    await fabric.close()
    if (before === undefined) delete process.env[PLUS_URL_VARIABLE]
    else process.env[PLUS_URL_VARIABLE] = before
  }, 120_000)

  const engine = () => a.mms.netEngine
  const set = (address: string) => a.dispatch('netEngine.plusAddress', { address }, true)
  /** The helper running now is a new one, and it has said hello. */
  const restarted = async (previous: unknown) => {
    await eventually(() => expect(engine().currentHelper()).not.toBe(previous))
    await eventually(() => expect(engine().helperStatus().state).toBe('running'))
    a.engine = engine().currentHelper()!
  }
  const savedFile = () => join(engine().profileDir, 'net-engine', 'plus-address.json')

  it('restarts the helper with the saved address, and the pairings stay', async () => {
    const first = engine().currentHelper()
    const status = await set(' https://Mousse.Avarnic.com/ ')
    expect(status.plusAddress).toEqual({ setting: 'https://mousse.avarnic.com' })
    await restarted(first)
    expect(starts).toHaveLength(1)
    expect(starts[0][PLUS_URL_VARIABLE]).toBe('https://mousse.avarnic.com')
    await eventually(() => expect(engine().status().devices).toEqual([expect.objectContaining({ name: 'b computer', state: 'connected' })]))

    // The same address again is no change: the helper keeps running.
    const same = engine().currentHelper()
    await set('https://mousse.avarnic.com')
    expect(engine().currentHelper()).toBe(same)
    expect(starts).toHaveLength(1)
  }, 60_000)

  it('refuses an address the helper would refuse, and changes nothing', async () => {
    const running = engine().currentHelper()
    for (const bad of [
      'mousse.avarnic.com',
      'https://mousse.avarnic.com/plus',
      'ftp://mousse.avarnic.com',
      'https://me@mousse.avarnic.com',
      // A local http stand-in goes through the environment: a release helper would refuse it and not start.
      'http://127.0.0.1:8787'
    ])
      await expect(set(bad), bad).rejects.toThrow('Use an https:// address like https://plus.example.com')
    expect(engine().currentHelper()).toBe(running)
    expect(starts).toHaveLength(1)
    expect(engine().status().plusAddress).toEqual({ setting: 'https://mousse.avarnic.com' })
  })

  it('cleared, restarts the helper with the address it gets without the setting', async () => {
    const running = engine().currentHelper()
    const status = await set('')
    expect(status.plusAddress).toEqual({})
    expect(existsSync(savedFile())).toBe(false)
    await restarted(running)
    expect(starts).toHaveLength(2)
    expect(starts[1][PLUS_URL_VARIABLE]).toBe(helperEnv(process.env)[PLUS_URL_VARIABLE])
    await eventually(() => expect(engine().status().devices).toEqual([expect.objectContaining({ name: 'b computer', state: 'connected' })]))
  }, 60_000)

  it("lets the service's environment win: it shows, and the setting can't change", async () => {
    await set('https://mousse.avarnic.com')
    await restarted(a.engine)
    // An explicit default port is the same origin, as the helper takes it.
    process.env[PLUS_URL_VARIABLE] = 'https://plus.example:443'
    try {
      expect(engine().status().plusAddress).toEqual({
        setting: 'https://mousse.avarnic.com',
        environment: 'https://plus.example'
      })
      expect(engine().helperEnvironment()[PLUS_URL_VARIABLE]).toBe('https://plus.example')
      const running = engine().currentHelper()
      await expect(set('')).rejects.toThrow('MOUSSE_NET_PLUS_URL sets the Mousse ID address')
      expect(engine().currentHelper()).toBe(running)
      expect(engine().plusSetting()).toBe('https://mousse.avarnic.com')
    } finally {
      delete process.env[PLUS_URL_VARIABLE]
    }
  }, 60_000)

  it('saves one at a time: each restart waits until the helper before it has exited', async () => {
    const before = starts.length
    const running = engine().currentHelper()
    await Promise.all([set('https://one.example'), set('https://two.example'), set('https://three.example')])
    await restarted(running)
    expect(starts.slice(before).map((env) => env[PLUS_URL_VARIABLE])).toEqual([
      'https://one.example',
      'https://two.example',
      'https://three.example'
    ])
    expect(liveAtLaunch).toEqual(liveAtLaunch.map(() => 0))
    expect(engine().plusSetting()).toBe('https://three.example')
  }, 60_000)

  it('starts no helper when networking is switched off while a save restarts it', async () => {
    // The save's restart waits for the old helper to exit while Disable, having saved the switch off, is still
    // winding down: the exit is reported only then.
    let releaseExit!: () => void
    exitHeld = new Promise((resolve) => (releaseExit = resolve))
    let releaseDisable!: () => void
    const disableHeld = new Promise<void>((resolve) => (releaseDisable = resolve))
    const cloudflare = engine().cloudflare
    const useOrigin = cloudflare.useOrigin.bind(cloudflare)
    cloudflare.useOrigin = async (origin) => {
      await disableHeld
      return useOrigin(origin)
    }
    const before = starts.length
    try {
      const saving = engine().setPlusAddress('https://four.example')
      await eventually(() => expect(engine().helperStatus().state).toBe('off'))
      const off = engine().disable()
      releaseExit()
      await saving
      releaseDisable()
      await off
    } finally {
      cloudflare.useOrigin = useOrigin
      exitHeld = Promise.resolve()
    }
    expect(starts.length).toBe(before)
    expect(engine().currentHelper()).toBeUndefined()
    expect(engine().status().helper.state).toBe('off')
    // The address was saved: the next start uses it.
    expect(engine().plusSetting()).toBe('https://four.example')
  }, 60_000)
})
