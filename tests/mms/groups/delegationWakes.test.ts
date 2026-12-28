import { expect, it, vi } from 'vitest'
import { DelegationWakes } from '../../../src/mms/groups/runtime/wakes'
import { revisionFromValue } from '../../../src/mms/integrations/revision'
import type { AbilityPorts } from '../../../src/mms/groups/runtime/abilities'
import type { DelegationSource } from '../../../src/mms/groups/runtime/delegation'

const delivered = vi.hoisted(() => vi.fn())
vi.mock('../../../src/mms/groups/runtime/delegation', () => ({
  async dispatchDelegation(ports: AbilityPorts, source: DelegationSource, id: string, signal: AbortSignal) {
    const job = await source.verified(ports.profileId, ports.groupId, id, signal)
    if (job) delivered(job)
  }
}))

const ids = { groupId: 'a'.repeat(32), requestId: 'b'.repeat(32), wakeId: 'c'.repeat(32) }
const pin = { profileId: 'isolated', installationId: 'installation', kind: 'free_busy' }
const signed = { kind: 'run', call: { ability: pin.kind, resource: 'f'.repeat(64) }, fence: {} }
const selection = {
  resourceId: signed.call.resource, digest: revisionFromValue(pin),
  isolatedProfileId: pin.profileId, installationId: pin.installationId
}

async function run(overrides = {}, replace = false, revoke = false) {
  delivered.mockClear()
  const wakes = new DelegationWakes('local')
  const ports = {
    profileId: 'local', groupId: ids.groupId, isolatedProfileId: pin.profileId,
    active: () => true, bindings: { selected: () => pin }
  } as unknown as AbilityPorts
  const open = vi.fn(async () => {
    if (revoke) wakes.invalidate(ids.groupId)
    return {
      lifetime: new AbortController().signal,
      signed: { ...signed, profileId: 'local', isolatedProfileId: pin.profileId, ...(replace && { to: 'other' }) }
    } as unknown as Awaited<ReturnType<DelegationSource['verified']>>
  })
  const take = vi.fn(async () => ({ ...ids, signed, selection, snapshot: {}, confirmations: [], expires: Date.now() + 60_000, ...overrides }))
  await new Promise<void>(resolve => {
    wakes.bind(async () => ({ ports, open, close: async () => resolve() }))
    const frame = { ev: 'groups.wake', ...ids }
    wakes.accept(frame, take, () => true)
    wakes.accept(frame, take, () => true)
  })
  expect(take).toHaveBeenCalledTimes(1)
  return open
}

it.each([{ snapshot: undefined }, { snapshot: [] }, { confirmations: null }, { confirmations: {} }])('rejects incomplete policy evidence %j', async value => {
  expect(await run(value)).not.toHaveBeenCalled()
})

it.each([undefined, 0, -1, NaN, 'tomorrow'])('rejects a missing, expired or malformed deadline %s', async expires => {
  expect(await run({ expires })).not.toHaveBeenCalled()
  expect(delivered).not.toHaveBeenCalled()
})

it('delivers only once for an exact signed step and matching local tool', async () => {
  await run()
  expect(delivered).toHaveBeenCalledTimes(1)
})

it.each(['groupId', 'requestId', 'wakeId'])('rejects a mismatched %s before opening', async key => {
  expect(await run({ [key]: 'd'.repeat(32) })).not.toHaveBeenCalled()
  expect(delivered).not.toHaveBeenCalled()
})

it.each(['installationId', 'isolatedProfileId', 'digest', 'resourceId'])('rejects a changed %s', async key => {
  await run({ selection: { ...selection, [key]: '0'.repeat(64) } })
  expect(delivered).not.toHaveBeenCalled()
})

it('rejects a substituted destination and revocation while opening', async () => {
  await run({}, true)
  expect(delivered).not.toHaveBeenCalled()
  await run({}, false, true)
  expect(delivered).not.toHaveBeenCalled()
})
