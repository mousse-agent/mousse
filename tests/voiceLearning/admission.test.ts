/** Which single requests a model on a local server may serve: Voice Learning, when the person chose it, and no other. */
import { expect, it } from 'vitest'
import { admit, isPlan, type AdmissionEntry } from '../../src/mms/harness/oneShot/admission'

const facts = { tools: 'none_offered', attempts: 'one', isolation: 'verified', launch: 'in_process', audience: 'own_threads' }
const entry = {
  label: 'Local server', enabled: true, checked: true,
  route: () => ({ route: { id: 'pi-local', facts } }),
  model: () => ({ local: true }),
  identity: () => ({ instanceId: 'local', runtime: 'r' })
} as unknown as AdmissionEntry

it.each([['voice_learning', true], ['thread_title', false], ['bot_digest', false]] as const)('a local model may serve %s: %s', (op, may) => {
  expect(isPlan(admit(op, { kind: 'model', instanceId: 'local', model: 'small' }, { entry: () => entry }))).toBe(may)
})
