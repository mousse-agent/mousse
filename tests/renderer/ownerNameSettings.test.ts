// @vitest-environment jsdom
/**
 * Settings → General → You → What bots call you (docs/plans/what-bots-call-you.md), over the real service side: the
 * window's settings bridge reads a real profile file and its saves go through `ownerAddress.set`. The field shows the
 * name or Not set, saves on Enter or when it loses focus, clears with an empty field, keeps what is saved after a
 * reload, and says when a save failed, showing the saved name again.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GeneralSettings } from '../../src/renderer/components/settings/GeneralSettings'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { OwnerAddress } from '../../src/mms/settings/OwnerAddress'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { MousseSettings } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let home: string
let service: { settings: SettingsStore; ownerAddress: OwnerAddress }

/** The profile as the service opens it, and a window bridged to it as the app's preload is. */
function openProfile() {
  const config = MousseConfigStore.load(home)
  const settings = new SettingsStore(config)
  const ownerAddress = new OwnerAddress(config)
  ownerAddress.migrate()
  service = { settings, ownerAddress }
  const listeners = new Set<(settings: MousseSettings) => void>()
  const ctx = { mms: service, connection: { clientType: 'gui' }, emitEvent: (type: string, data: { settings: MousseSettings }) => { if (type === 'settings.changed') for (const listener of listeners) listener(data.settings) } } as unknown as HandlerContext
  ;(window as unknown as { mousse: unknown }).mousse = {
    settings: {
      get: async () => service.settings.get(),
      onChanged: (listener: (settings: MousseSettings) => void) => { listeners.add(listener); return () => listeners.delete(listener) }
    },
    platformRequest: { request: (method: string, params: unknown) => dispatchMethod(ctx, method, params) }
  }
}

const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
async function show() {
  await act(async () => root.render(createElement(GeneralSettings, { settings: service.settings.get(), onUpdate: async () => {} })))
  await settle()
}
const field = () => host.querySelector<HTMLInputElement>('input[aria-label="What bots call you"]')
const row = () => field()?.closest('.settings-item') ?? null
async function type(value: string) {
  const input = field()!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => { input.focus(); setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function key(name: string) {
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
  await settle()
}
async function blur() {
  await act(async () => { field()!.blur() })
  await settle()
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-owner-name-settings-'))
  writeFileSync(join(home, 'mousse.conf'), JSON.stringify({ version: 1, settings: { profile: { username: 'Wobbly Pickle' } } }))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  rmSync(home, { recursive: true, force: true })
})

describe('What bots call you', () => {
  it('is the first group, You; a generated old name shows as Not set', async () => {
    openProfile()
    await show()
    expect(host.querySelector('.settings-group-title, .settings-group h3')?.textContent).toBe('You')
    expect(row()?.textContent).toContain('What bots call you')
    expect(row()?.textContent).toContain('Every bot uses only this name.')
    expect(field()).toMatchObject({ value: '', placeholder: 'Not set' })
  })

  it('saves on Enter, keeps it after a reload, and clears it with an empty field (Escape puts back what is saved)', async () => {
    openProfile()
    await show()
    await type('  Sam ')
    await key('Enter')
    expect(service.ownerAddress.name()).toBe('Sam')
    expect(field()?.value).toBe('Sam')

    // A new window on the same profile, read from the file.
    act(() => root.unmount())
    root = createRoot(host)
    openProfile()
    await show()
    expect(field()?.value).toBe('Sam')

    await type('Samuel')
    await key('Escape')
    expect(field()?.value).toBe('Sam')
    expect(service.ownerAddress.name()).toBe('Sam')

    await type('')
    await blur()
    expect(service.ownerAddress.name()).toBeNull()
    expect(field()).toMatchObject({ value: '', placeholder: 'Not set' })
  })

  it('a save that fails says so on the row, and the field shows the saved name again', async () => {
    openProfile()
    await show()
    await type('Sam')
    await blur()
    // The profile's file can't be replaced any more.
    const conf = join(home, 'mousse.conf')
    rmSync(conf)
    mkdirSync(conf)
    await type('Mallory')
    await act(async () => { field()!.blur(); await new Promise((resolve) => setTimeout(resolve, 3000)) })
    await settle()
    expect(row()?.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save the name. Try again.")
    expect(field()?.value).toBe('Sam')
    expect(service.ownerAddress.name()).toBe('Sam')
  }, 30_000)
})
