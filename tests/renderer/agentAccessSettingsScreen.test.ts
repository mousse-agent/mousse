// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentAccessSettings } from '../../src/renderer/components/settings/AgentAccessSettings'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { getDefaultSettings, normalizeAgentAccessSettings, type AgentAccessSettings as AccessSetting, type MousseSettings } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let home: string
let store: SettingsStore

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  home = mkdtempSync(join(tmpdir(), 'mousse-agent-access-screen-'))
  store = new SettingsStore(MousseConfigStore.load(home))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  rmSync(home, { recursive: true, force: true })
})

/** The screen wired to a real settings store, the way Settings wires it to the daemon. */
function show(initial?: Partial<AccessSetting>) {
  if (initial) store.set({ agentAccess: initial })
  const updates = vi.fn()
  const draw = () => act(() => root.render(createElement(AgentAccessSettings, {
    settings: store.get() as MousseSettings,
    updateSettings: async (partial) => {
      updates(partial)
      store.set(partial)
      draw()
    }
  })))
  draw()
  return { updates }
}

/** What the daemon reads when it grants a new turn: the saved setting, reloaded from disk. */
const savedByDaemon = (): AccessSetting => normalizeAgentAccessSettings(new SettingsStore(MousseConfigStore.load(home)).get().agentAccess)

const text = () => host.textContent ?? ''
const click = (target: Element) => act(() => { (target as HTMLElement).click() })
describe('Settings > Agents > Access', () => {
  it('has no access level or project list: agents read and manage every thread', () => {
    show()
    expect(host.querySelector('[aria-label="Agent access level"]')).toBeNull()
    expect(text()).not.toContain('All projects')
    expect(text()).not.toContain('Lineage only')
  })

  it('an older profile that stored a level, projects and other-device switches reads as the switches alone, with no row for them', () => {
    show({ level: 'read', projectIds: ['p2'], answerApprovals: true, remoteSubagents: true, computers: ['node-a'], fromOtherDevices: true } as Partial<AccessSetting>)
    expect(savedByDaemon()).toEqual({ answerApprovals: true, computerUse: true })
    expect(host.querySelector('#agent-access-remote-subagents')).toBeNull()
    expect(host.querySelector('#agent-access-from-other-devices')).toBeNull()
    expect(text()).not.toContain('other devices')
  })

  describe('answering approvals on other threads', () => {
    const answerSwitch = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Answer approvals on other threads"]')
    const on = () => answerSwitch()!.getAttribute('aria-checked') === 'true'

    it('is off for a profile that never touched it, with a clear warning', () => {
      show()
      expect(answerSwitch()).not.toBeNull()
      expect(on()).toBe(false)
      expect(normalizeAgentAccessSettings(getDefaultSettings().agentAccess).answerApprovals).toBe(false)
      expect(text()).toContain('Use with care.')
      expect(text()).toContain('within their own permission mode')
      expect(text()).toContain('approve a command, a file change or a tool that another thread asked to run')
      expect(text()).toContain('never its own thread')
      expect(text()).toContain('Off by default')
    })

    it('saves the whole setting when switched, and the daemon reads it back', () => {
      const { updates } = show()
      click(answerSwitch()!)
      expect(updates).toHaveBeenCalledTimes(1)
      expect(updates).toHaveBeenCalledWith({ agentAccess: { answerApprovals: true, computerUse: true } })
      expect(on()).toBe(true)
      expect(savedByDaemon()).toEqual({ answerApprovals: true, computerUse: true })
      click(answerSwitch()!)
      expect(savedByDaemon().answerApprovals).toBe(false)
    })
  })

  it('keeps each rule in one line, with the exact terms one keyboard step away', () => {
    show()
    const approvals = host.querySelector('#agent-access-answer-approvals')!.closest('.settings-item')!
    const toggle = approvals.querySelector<HTMLButtonElement>('.settings-more-btn')!
    const body = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(body.hidden).toBe(true)
    expect(body.textContent).toContain('Requests the provider asks for itself')
    act(() => toggle.focus())
    click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(body.hidden).toBe(false)
    // The words always shown stay short: no paragraph of rules.
    const shown = (element: Element) => [...element.childNodes].map((node) => (node instanceof HTMLElement && node.hidden ? '' : node.textContent ?? '')).join('')
    for (const desc of host.querySelectorAll('.settings-item-desc')) {
      act(() => { for (const entry of desc.querySelectorAll<HTMLElement>('.settings-more-body')) entry.hidden = true })
      expect(shown(desc).split(/[.!?](?:\s|$)/).filter((part) => part.trim().length > 1).length, shown(desc)).toBeLessThanOrEqual(3)
    }
  })
})
