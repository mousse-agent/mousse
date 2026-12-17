// @vitest-environment jsdom
/**
 * Roll back in the provider editor's Setup: the version now and the one to go back to, rolling back, and failed with
 * the reason and Retry. One click rolls back Mousse's own install, or runs the command for a copy the user installed,
 * whose command shows to copy only once that failed. One Mousse cannot run gets the steps instead of a button.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentEditor } from '../../src/renderer/components/providers/ProviderEditor'
import type { InstanceActions } from '../../src/renderer/components/providers/CliSections'
import { describeStatus, type InstanceSnapshot, type RollbackOffer } from '../../src/shared/harness/status'
import type { ProviderOperationEvent } from '../../src/shared/harness/types'
import { snapshot } from '../providerSnapshotFixture'

describe('Roll back in Setup', () => {
  let host: HTMLDivElement
  let root: Root
  let rollback: ReturnType<typeof vi.fn>

  const managedCodex = (offer: RollbackOffer | undefined): InstanceSnapshot =>
    snapshot({
      instanceId: 'codex', driver: 'codex', displayName: 'Codex',
      binary: { path: '/m/codex/0.162.1/bin/codex', version: '0.162.1', source: 'managed', owner: 'managed' },
      ...(offer ? { rollback: offer } : {})
    })
  const mount = (entry: InstanceSnapshot, operation?: ProviderOperationEvent) => {
    const actions = { update: vi.fn(), rollback, configure: vi.fn(), recheck: vi.fn() } as unknown as InstanceActions
    act(() => root.render(createElement(AgentEditor, { snapshot: entry, status: describeStatus(entry), actions, ...(operation ? { operation } : {}), onSaveModelPrefs: async () => {}, onRefreshModels: async () => {} })))
  }
  const state = () => host.querySelector('[data-testid="prov-rollback-state"]')?.textContent
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === label)

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    ;(window as unknown as { mousse: unknown }).mousse = { platform: 'linux' }
    rollback = vi.fn(async () => {})
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('one Mousse cannot run gets the steps in plain words, and no button', () => {
    const rows: Array<[RollbackOffer, InstanceSnapshot['binary'], string, string | undefined]> = [
      [{ version: '2.1.0', command: 'sudo npm i -g @anthropic-ai/claude-code@2.1.0', manual: true }, { path: '/usr/lib/node_modules/x/claude', version: '2.1.4', source: 'path', owner: 'npm' }, 'Run in a terminal with administrator rights.', 'sudo npm i -g @anthropic-ai/claude-code@2.1.0'],
      [{ version: '2.1.0' }, { path: 'C:\\winget\\claude.exe', version: '2.1.4', source: 'path', owner: 'winget' }, 'Reinstall v2.1.0 with WinGet.', undefined],
      [{ version: '1.5.21' }, { path: '/x/agy', version: '1.5.22', source: 'path', owner: 'standalone' }, 'Reinstall v1.5.21 manually.', undefined],
      [{ version: '2.1.0' }, { path: '/x/claude', version: '2.1.4', source: 'path', owner: 'unknown' }, 'Reinstall v2.1.0 manually.', undefined]
    ]
    for (const [offer, binary, howTo, command] of rows) {
      mount(snapshot({ binary, rollback: offer }))
      expect(state()).toBe(howTo)
      expect(button('Roll back')).toBeUndefined()
      expect(host.textContent).not.toContain(' now · ')
      if (command) {
        // In the page's own type: not a code element, which the font sheet forces to monospace.
        expect(host.querySelector('.prov-command-text')?.tagName).toBe('SPAN')
        expect(host.querySelector('.prov-command-text')?.textContent).toBe(command)
        expect(host.querySelector('[aria-label="Copy roll back command"]')).not.toBeNull()
      } else expect(host.querySelector('[aria-label="Copy roll back command"]')).toBeNull()
    }
  })
})
