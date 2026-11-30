// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentAccessSettings } from '../../src/renderer/components/settings/AgentAccessSettings'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import { normalizeAgentAccessSettings, type AgentAccessSettings as AccessSetting, type MousseSettings } from '../../src/shared/settings'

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
  act(() => root.render(createElement(AgentAccessSettings, {
    settings: store.get() as MousseSettings,
    updateSettings: async (partial) => { store.set(partial) },
    subagentRows: createElement('p', { id: 'subagent-row' }, 'Worktree per subagent')
  })))
}

/** What the daemon reads when it grants a new turn: the saved setting, reloaded from disk. */
const savedByDaemon = (): AccessSetting => normalizeAgentAccessSettings(new SettingsStore(MousseConfigStore.load(home)).get().agentAccess)

const text = () => host.textContent ?? ''

describe('Settings > Agents > Subagents', () => {
  it('has no access level, project list or Access group: agents read and manage every thread', () => {
    show()
    expect(host.querySelector('[aria-label="Agent access level"]')).toBeNull()
    expect(text()).not.toContain('All projects')
    expect(text()).not.toContain('Answer approvals on other threads')
    expect(host.querySelector('#subagent-row')).not.toBeNull()
  })

  it('an older profile that stored a level, projects, the approvals switch and other-device switches reads as computer use alone, with no row for them', () => {
    show({ level: 'read', projectIds: ['p2'], answerApprovals: true, remoteSubagents: true, computers: ['node-a'], fromOtherDevices: true } as Partial<AccessSetting>)
    expect(savedByDaemon()).toEqual({ computerUse: true })
    expect(host.querySelector('#agent-access-remote-subagents')).toBeNull()
    expect(host.querySelector('#agent-access-answer-approvals')).toBeNull()
    expect(text()).not.toContain('other devices')
  })
})
