// @vitest-environment jsdom
/**
 * An available update is a chip beside the version in the provider editor's heading. A runnable
 * update starts on a click; pointing at the chip or focusing it opens a card with the target version
 * and the command to copy. An update Mousse can't run only opens the card.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentEditor } from '../../src/renderer/components/providers/ProviderEditor'
import type { InstanceActions } from '../../src/renderer/components/providers/CliSections'
import { describeStatus, type InstanceSnapshot, type RollbackOffer, type UpdateAffordance } from '../../src/shared/harness/status'
import { snapshot } from '../providerSnapshotFixture'

describe('Update chip in the provider heading', () => {
  let host: HTMLDivElement
  let root: Root
  let update: ReturnType<typeof vi.fn>

  const mount = (affordance: UpdateAffordance) => {
    const entry = snapshot({ update: affordance })
    const actions = {
      enable: vi.fn(), install: vi.fn(), cancelInstall: vi.fn(), update, signIn: vi.fn(), signOut: vi.fn(), recheck: vi.fn(),
      configure: vi.fn(), removeInstall: vi.fn()
    } as unknown as InstanceActions
    act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions, onSaveModelPrefs: async () => {}, onRefreshModels: async () => {} })))
  }
  const chip = () => host.querySelector<HTMLButtonElement>('.prov-update-chip')!
  const card = () => document.querySelector<HTMLElement>('.prov-update-card')

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    ;(window as unknown as { mousse: unknown }).mousse = { platform: 'linux' }
    update = vi.fn(async () => {})
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('sits in the heading before Setup, and the status does not say the update again', () => {
    mount({ kind: 'advisory', command: 'npm i -g @anthropic-ai/claude-code', latestVersion: '2.2.0' })
    const heading = host.querySelector('.prov-editor-section')!
    expect(heading.contains(chip())).toBe(true)
    expect(chip().textContent).toBe('Update now')
    expect(host.textContent).not.toContain('Update available: 2.2.0')
  })

  it('opens a card with the version and the command to copy when pointed at, and closes after the pointer leaves', async () => {
    mount({ kind: 'advisory', command: 'npm i -g @anthropic-ai/claude-code', latestVersion: '2.2.0' })
    expect(card()).toBeNull()
    const wrap = chip().parentElement!
    act(() => { wrap.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    expect(card()!.textContent).toContain('Update to v2.2.0')
    expect(card()!.textContent).toContain('npm i -g @anthropic-ai/claude-code')
    expect(card()!.querySelector('[aria-label="Copy update command"]')).not.toBeNull()
    act(() => { wrap.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })) })
    await act(async () => { await new Promise((done) => setTimeout(done, 200)) })
    expect(card()).toBeNull()
  })

  it('runs the update on a click', () => {
    mount({ kind: 'one_click', owner: 'npm', latestVersion: '2.2.0' })
    act(() => chip().click())
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('only opens the card when Mousse cannot run the update', () => {
    for (const affordance of [
      { kind: 'notice', latestVersion: '2.2.0' },
      { kind: 'advisory', command: 'sudo npm i -g @anthropic-ai/claude-code', latestVersion: '2.2.0', manual: true }
    ] satisfies UpdateAffordance[]) {
      mount(affordance)
      expect(chip().textContent).toBe('Update available')
      act(() => chip().click())
      expect(update).not.toHaveBeenCalled()
      expect(card()!.textContent).toContain('Update to v2.2.0')
      act(() => chip().click())
    }
  })

  it('the card names who installed the copy, and says "can\'t tell" only when nobody is known', () => {
    const rows: Array<[UpdateAffordance, string]> = [
      [{ kind: 'advisory', owner: 'winget', command: 'winget upgrade --id OpenAI.Codex', latestVersion: '2.2.0' }, 'Installed with WinGet. Mousse runs this'],
      [{ kind: 'advisory', owner: 'choco', command: 'choco upgrade codex -y', latestVersion: '2.2.0', manual: true }, 'Installed with Chocolatey. Needs administrator rights'],
      [{ kind: 'notice', owner: 'nix', latestVersion: '2.2.0' }, 'Installed with Nix. Update it in your Nix configuration.'],
      [{ kind: 'notice', latestVersion: '2.2.0' }, "Mousse can't tell how this copy was installed."]
    ]
    for (const [affordance, note] of rows) {
      mount(affordance)
      const wrap = chip().parentElement!
      act(() => { wrap.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
      expect(card()!.textContent).toContain(note)
      act(() => { wrap.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    }
  })

  describe('Go back to the version that worked', () => {
    let rollback: ReturnType<typeof vi.fn>
    const mountBack = (offer: RollbackOffer | undefined, extra: Partial<InstanceSnapshot> = {}) => {
      rollback = vi.fn(async () => {})
      const entry = snapshot({ ...(offer ? { rollback: offer } : {}), ...extra })
      const actions = { update, rollback } as unknown as InstanceActions
      act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions, onSaveModelPrefs: async () => {}, onRefreshModels: async () => {} })))
    }
    const back = () => [...host.querySelectorAll<HTMLButtonElement>('.prov-update-chip')].find((button) => button.textContent?.startsWith('Go back'))

    it('one click installs that version, beside the update, which stays', () => {
      mountBack({ version: '2.1.0', command: 'claude install 2.1.0' }, { update: { kind: 'advisory', command: 'claude update', latestVersion: '2.2.0' } })
      expect(back()!.textContent).toBe('Go back to v2.1.0')
      expect([...host.querySelectorAll('.prov-update-chip')].map((chip) => chip.textContent)).toContain('Update now')
      act(() => back()!.click())
      expect(rollback).toHaveBeenCalledWith('2.1.0')
      expect(update).not.toHaveBeenCalled()
    })

    it('its card says what it is and has the command to copy', () => {
      // What the service sends for a native Claude Code install on 2.1.332 whose last good version was 2.1.330.
      mountBack(
        { version: '2.1.330', command: 'claude install 2.1.330' },
        { binary: { path: 'C:\\Users\\Me\\.local\\bin\\claude.exe', source: 'path', owner: 'standalone', version: '2.1.332' } }
      )
      expect(back()!.textContent).toBe('Go back to v2.1.330')
      act(() => { back()!.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
      expect(card()!.textContent).toContain('The last version that finished a turn here.')
      expect(card()!.textContent).toContain('claude install 2.1.330')
      expect(card()!.querySelector('[aria-label="Copy command"]')).not.toBeNull()
    })

    it('only opens the card when Mousse cannot run it', () => {
      for (const offer of [{ version: '2.1.0' }, { version: '2.1.0', command: 'sudo npm i -g x@2.1.0', manual: true }] satisfies RollbackOffer[]) {
        mountBack(offer)
        act(() => back()!.click())
        expect(rollback).not.toHaveBeenCalled()
        expect(card()!.textContent).toContain('Go back to v2.1.0')
        act(() => back()!.click())
      }
    })

    it('shows nothing while the installed version is the one that worked', () => {
      mountBack(undefined)
      expect(back()).toBeUndefined()
    })
  })

  it('shows no chip without an update', () => {
    const entry = snapshot()
    act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions: {} as InstanceActions, onSaveModelPrefs: async () => {}, onRefreshModels: async () => {} })))
    expect(host.querySelector('.prov-update-chip')).toBeNull()
  })
})
