/**
 * Settings → Devices on the services it talks to: the page of one computer, mounted on its real daemon, with another
 * computer that joins it over the fake network. What a person presses here is checked by what the other computer may do
 * afterwards, which only holds while both sides mean the same by every request.
 */
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Fabric, eventually, rowFor, type Computer } from '../netEngine/checks/harness'
import { button, choice, click, flush, mount, pick, text, unmount } from './devicesHarness'

// A document beside Node's own globals, which the daemon needs as they are (its URL, its bytes).
await vi.hoisted(async () => {
  const { JSDOM } = await import('jsdom')
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', pretendToBeVisual: true })
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'SVGElement', 'Event', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
    Object.defineProperty(globalThis, key, { value: key === 'window' ? window : Reflect.get(window, key), configurable: true, writable: true })
})

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { RemoteDevicesSection } = await import('../../src/renderer/components/netEngine/RemoteDevicesSection')
const { dismissToastByKey, isToastShown } = await import('../../src/renderer/components/ui/Toast')

describe('a mode, from the page to the other computer', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']
  fabric.network.bothWays = true
  let studio: Computer
  let laptop: Computer
  /** What `laptop` hears when it asks what it may do on `studio`. */
  const there = async () => {
    const { localId } = rowFor(laptop, studio)!
    return (await laptop.dispatch('bridge.access.there', { node: localId }, true)) as { state: string; access?: { level: string } }
  }
  /** Something on the page or behind it, once it holds; the page's own reads run meanwhile. */
  const until = (check: () => unknown) =>
    eventually(async () => {
      await flush()
      await check()
    })
  const here = () => document.querySelector<HTMLElement>('.dp-side.here')!
  const shown = () => [...here().querySelectorAll('[role="radio"][aria-checked="true"]')].map((item) => text(item)).join()

  beforeAll(async () => {
    // The daemon speaks when it wants to, outside any step of the test.
    const error = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args) => (/not wrapped in act/.test(String(args[0])) ? undefined : error(...args)))
    const computer = (name: string, address: string) => {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://${address}:47100`])
      fabric.network.ports.set(identity, 47100)
      return fabric.computer(name)
    }
    ;[studio, laptop] = await Promise.all([computer('studio', '192.168.63.1'), computer('laptop', '192.168.63.2')])
    const heard = new Set<(change: object) => void>()
    const push = studio.events.push.bind(studio.events)
    studio.events.push = (...events) => {
      for (const { type, data } of events) if (type === 'ui.notify' && data?.kind === 'net-engine') for (const tell of heard) tell({})
      return push(...events)
    }
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request: (method: string, params: unknown) => studio.dispatch(method, params, true) },
      netEngine: { onChanged: (tell: (change: object) => void) => (heard.add(tell), () => heard.delete(tell)) }
    }
  }, 60_000)
  afterAll(async () => {
    unmount()
    await fabric.close()
  }, 60_000)

  it('lets a device in to read, gives it more when it asks, takes it back and removes it', async () => {
    const invite = await studio.dispatch('netEngine.invite', { way: 'lan' }, true)
    const joined = laptop.dispatch('netEngine.join', { ticket: invite.uri }, true)
    await mount(createElement(EngineDevicesSection, {}))
    await until(() => expect(text()).toContain('What may it do here?'))
    expect(button('Allow')?.disabled).toBe(true)
    await pick('Read-only')
    await click(button('Allow'))
    await joined
    await until(async () => expect(await there()).toMatchObject({ state: 'known', access: { level: 'read' } }))
    await until(() => expect(shown()).toBe('Read-only'))

    // It asks for more, and gets it once that is picked here.
    await laptop.dispatch('netEngine.access.ask', { node: rowFor(laptop, studio)!.localId, level: 'full' }, true)
    await until(() => expect(text()).toContain('asks for Full'))
    const asked = document.querySelector('.ask-box')
    await pick('Full', asked)
    dismissToastByKey('devices-change')
    await click(button('Allow', asked))
    await until(async () => expect((await there()).access?.level).toBe('full'))
    await until(() => expect(isToastShown('devices-change')).toBe(true))
    await until(() => expect(shown()).toBe('Full'))

    // Nothing of it runs, so Off is saved as soon as it is chosen.
    await click(choice('Off', here()))
    await until(async () => expect((await there()).access?.level ?? 'off').toBe('off'))
    await until(() => expect(shown()).toBe('Off'))

    await click(document.querySelector<HTMLElement>('button[aria-label^="Remove "]'))
    const box = () => document.querySelector('[role="dialog"][aria-label^="Remove "]')
    await until(() => expect(button('Remove', box())?.disabled).toBe(false))
    await click(button('Remove', box()))
    await until(() => expect(rowFor(studio, laptop)).toBeUndefined())
    await until(() => expect(document.querySelector('button[data-device-node]')).toBeNull())
    unmount()
  }, 60_000)

  it('changes a mode on another computer where this one has Full, until it lowers itself there', async () => {
    const { callerOnOwner } = await fabric.pair(studio, laptop)
    await mount(createElement(RemoteDevicesSection, { node: callerOnOwner, name: 'laptop', picker: null, onBack: () => undefined }))
    // Its only device is this computer, so it is open: how the two are connected is said there too.
    await until(() => expect(document.querySelector('.dp-side.there .dp-who')?.textContent).toContain('studio computer'))
    expect(document.querySelectorAll('.dp-lane').length).toBeGreaterThan(0)
    await until(() => expect(shown()).toBe('Full'))
    await click(choice('Read-only', here()))
    await until(() => expect(button('Save', here())?.disabled).toBe(false))
    await click(button('Save', here()))
    // It can't take that back from here, so it is asked first.
    await until(() => expect(text()).toContain('studio computer will lose Full on laptop'))
    expect((await studio.dispatch('bridge.access.there', { node: callerOnOwner }, true)).access.level).toBe('full')
    await click(button('Save', document.querySelector('.devices-dialog-actions')))
    await until(async () => expect((await studio.dispatch('bridge.access.there', { node: callerOnOwner }, true)).access.level).toBe('read'))
    // It may no longer read or change anything there.
    await expect(studio.dispatch('deviceAccess.list', { node: callerOnOwner }, true)).rejects.toThrow()
    await expect(studio.dispatch('deviceAccess.set', { node: callerOnOwner, device: rowFor(laptop, studio)!.localId, level: 'full' }, true)).rejects.toThrow()
  }, 60_000)
})
