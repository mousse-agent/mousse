import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ProviderIcon, resetRegisteredIcons } from '../../src/renderer/lib/providerIcons'
import { applySnapshotsEvent, DEVICE_SCOPE, useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { snapshot } from '../providerSnapshotFixture'

const render = (providerId: string) => renderToStaticMarkup(createElement(ProviderIcon, { providerId, size: 16 }))

/** Two registry icons as the daemon sends them: a one-ink mark, and a tile with a white cut-out. */
const INK = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M0 0h16v16z"/></svg>').toString('base64')}`

function acpEntry(instanceId: string, agentId?: string, icon?: Pick<InstanceSnapshot, 'iconDataUrl' | 'iconMonochrome'>): InstanceSnapshot {
  return snapshot({
    instanceId,
    driver: 'acp',
    displayName: instanceId,
    builtIn: false,
    config: { home: 'default', args: [], env: {}, ...(agentId ? { source: { kind: 'registry', agentId, version: '1.0.0', distribution: 'binary' } } : {}) },
    ...icon
  })
}

describe('ACP agent logos', () => {
  afterEach(() => {
    useProviderSnapshotsStore.setState({ scopes: {} })
    resetRegisteredIcons()
  })
  const generic = () => render('acp')

  it('shows only SVG data URLs, never a remote icon', () => {
    applySnapshotsEvent({
      scope: DEVICE_SCOPE,
      snapshots: [
        acpEntry('acp:remote', 'remote', { iconDataUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/goose.svg', iconMonochrome: true }),
        acpEntry('acp:escape', 'escape', { iconDataUrl: `${INK}")`, iconMonochrome: true }),
        acpEntry('acp:png', 'png', { iconDataUrl: 'data:image/png;base64,AAAA', iconMonochrome: false })
      ]
    })
    for (const id of ['acp:remote', 'acp:escape', 'acp:png']) expect(render(id), id).toBe(generic())
  })
})
