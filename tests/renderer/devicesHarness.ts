/**
 * The daemon behind Settings → Devices for the mounted-page tests: a networking status that changes when a test says
 * so, every request it was asked, and the few DOM reads they share. `answers` replaces what one method answers.
 */
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { expect } from 'vitest'
import type { DeviceAccess } from '../../src/shared/netEngine/deviceAccess'
import type { NetEngineDevice, NetEngineStatus } from '../../src/shared/netEngine/local'
import type { AccessEnds, AccessRow, AccessView, DeviceActivity, Level } from '../../src/shared/access'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Both computers have Full on the other; nothing runs on a phone, so nothing is said of that way. */
export const accessOf = (fields: Pick<Partial<NetEngineDevice>, 'deviceKind'> = {}): DeviceAccess => ({
  ...(fields.deviceKind ? {} : { there: { kind: 'level', level: 'full', raise: [], ask: { state: 'none' } } }),
  here: { level: 'full', change: 'now' }
})

export const device = (fields: Partial<NetEngineDevice> & { node: string }): NetEngineDevice => ({
  name: 'Studio',
  shortId: 'a1b2c3d4',
  state: 'connected',
  online: true,
  access: accessOf(fields),
  ...fields
})

/** What the page is told of modes. A device that isn't in `modes` has the one its `access.here` says: Full. */
interface Given {
  modes?: Record<string, Partial<AccessRow>>
  tickable?: AccessView['tickable']
  ends?: Partial<AccessEnds>
}

type Params = Record<string, unknown> | undefined

export function daemon(initial: Partial<NetEngineStatus> = {}, answers: Record<string, (params: any) => unknown> = {}, given: Given = {}) {
  const { modes = {}, tickable = [] } = given
  const state: { status: NetEngineStatus } = {
    status: { enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], ...initial }
  }
  const status = (): NetEngineStatus => ({
    ...state.status,
    devices: state.status.devices.map((item) => {
      const { level, fresh } = modes[item.node] ?? {}
      return level || fresh ? { ...item, access: { ...item.access, here: { change: 'now', level: level ?? 'off', ...(fresh ? { fresh } : {}) } } } : item
    })
  })
  const access = (): AccessView => ({
    // One row for a device, however many pairings there are with it.
    devices: status()
      .devices.filter((item, at, all) => !item.deviceId || all.findIndex((other) => other.deviceId === item.deviceId) === at)
      .map((item) => ({
        device: item.node,
        name: item.name,
        kind: item.deviceKind ?? 'computer',
        direction: item.direction ?? 'both',
        online: item.online,
        projects: null,
        level: item.access.here.level,
        ...(item.access.here.fresh ? { fresh: true } : {}),
        ...modes[item.node]
      })),
    tickable
  })
  const calls: Array<[string, Params]> = []
  const changed = new Set<(change: { profileId?: string }) => void>()
  const opened: string[] = []
  const request = async (method: string, params: Params) => {
    calls.push([method, params])
    if (answers[method]) return answers[method]!(params)
    switch (method) {
      case 'bridge.nodes':
        return {
          nodes: state.status.devices.map((item) => ({
            node: item.node,
            name: item.name,
            self: false,
            revoked: false,
            caps: ['read', 'chat', 'write', 'settings'],
            kind: item.deviceKind ?? 'computer',
            state: item.online ? 'open' : 'closed',
            source: 'engine',
            routes: []
          }))
        }
      case 'netEngine.routes.available':
        return { ways: [{ way: 'lan', state: 'ready', routes: ['tcp://192.168.1.20:47100'] }] }
      case 'netEngine.invite':
        return params?.kind === 'direct'
          ? { invitation: 'inv-code', way: params.way, address: '192.168.1.20:47100', addresses: [], code: 'K7QM-2XPA-9RTE', attemptsLeft: 5, expiresAt: soon() }
          : { invitation: 'inv-link', uri: LINK, expiresAt: soon() }
      case 'deviceAccess.ends':
        return { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0, ...given.ends }
      case 'deviceAccess.set': {
        const { device, level, projects = null } = params as { device: string; level: Level; projects?: AccessRow['projects'] }
        const { fresh: _, ...held } = modes[device] ?? {}
        const ticked = held.level === 'read' ? held.projects : held.ticked
        modes[device] = { ...held, level, projects, ticked: level === 'read' ? undefined : ticked }
        return access()
      }
      case 'deviceAccess.list':
      case 'deviceAccess.remove':
        return access()
      case 'net.status':
        return { enabled: false }
      case 'deviceAccess.activity':
        return { now: Date.now(), since: 0, entries: [], rules: [], counts: [], uncertain: 0, refused: 0, reads: { calls: 0, bytes: 0, hours: [] } } satisfies DeviceActivity
      default:
        return status()
    }
  }
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    providers: { openLoginUrl: async (url: string) => void opened.push(url) },
    netEngine: {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      }
    }
  }
  return {
    state,
    /** Pages opened in the person's browser. */
    opened,
    called: (method: string) => calls.filter(([name]) => name === method).map(([, params]) => params),
    /** The daemon's status changes and it says so. */
    change: async (next: Partial<NetEngineStatus>) => {
      state.status = { ...state.status, ...next }
      await act(async () => {
        for (const cb of changed) cb({})
      })
      await flush()
    }
  }
}

export const LINK = 'mousse://pair?n=Studio#AAAAAAAAAAAAAAAAAAAAAAAA'
export const soon = () => Math.floor(Date.now() / 1000) + 300

export const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

let root: Root | undefined
let host: HTMLElement | undefined

/** Shows `element`, on a fresh page when `unmount` came before it; the daemon's answers land with `flush`. */
export const render = async (element: ReactElement) => {
  if (!root) {
    // Settings shows only once the window's profile is bound; before that nothing reads the computers.
    useAppStore.setState({ profileReady: true })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  }
  await act(async () => root!.render(element))
}

export const mount = async (element: ReactElement) => {
  await render(element)
  await flush()
}

export const unmount = () => {
  act(() => root?.unmount())
  host?.remove()
  root = host = undefined
  document.body.innerHTML = ''
  // Each case starts with no computers listed, as a fresh window does.
  useComputersStore.setState(NO_COMPUTERS)
}

export const text = (within: Element | null = document.body) => (within?.textContent ?? '').replace(/\s+/g, ' ')

/** A part of the page by its accessible name. */
export const part = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)

export const button = (label: string, within: ParentNode | null = document) =>
  [...(within?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label
  )

export const click = async (target: HTMLElement | null | undefined) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}

export const type = async (input: HTMLInputElement | null | undefined, value: string) => {
  expect(input).toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Picks `option` in the select named `label`, within `within`. */
export const choose = async (label: string, option: string, within: ParentNode = document) => {
  await click(within.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`))
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim().startsWith(option)))
}

/** The choice `label` in a row of choice. */
export const choice = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === label)

/** Answers what a device may do, within `within`: Read-only is for all projects, or for the ones named. */
export const pick = async (mode: 'Off' | 'Read-only' | 'Full', within: ParentNode | null = document, projects?: string[]) => {
  await click(choice(mode, within!))
  if (!projects) return
  await click(tick('All projects', within!))
  for (const name of projects) await click(tick(name, within!))
}

/** The box beside `label`. */
export const tick = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll('label')].find((item) => text(item) === label)?.querySelector<HTMLInputElement>('input[type="checkbox"]')
