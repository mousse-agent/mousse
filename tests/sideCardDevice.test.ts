import { describe, expect, it } from 'vitest'
import { buildDeviceMenu, buildRunOnOptions, workspaceDraftForChoice } from '../src/renderer/components/sideCard/deviceMenu'
import type { Device } from '../src/renderer/lib/netDevices'

const device = (patch: Partial<Device>): Device => ({
  node: 'node-1' as Device['node'],
  name: 'Studio',
  caps: [],
  keyEpoch: 1,
  expiresAt: 0,
  self: false,
  revoked: false,
  state: 'open',
  ...patch
})

describe('a private draft in the side card (issue #672)', () => {
  it('keeps Private when a checkout choice is picked, and offers no other computer', () => {
    const workspace = { projectId: 'p1', worktreeEnabled: false, localOnly: true }
    expect(workspaceDraftForChoice(workspace, 'worktree')).toEqual({ projectId: 'p1', worktreeEnabled: true, worktreePicked: true, localOnly: true })
    const devices = [device({ node: 'big' as Device['node'], name: 'Studio', kind: 'computer' })]
    expect(buildDeviceMenu({ localName: 'Mac', devices, workspace: { ...workspace, localOnly: false } }).runOn).not.toBeNull()
    expect(buildDeviceMenu({ localName: 'Mac', devices, workspace }).runOn).toBeNull()
  })
})
