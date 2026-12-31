/**
 * Which models Voice Learning may ask: one on a local server, which otherwise serves only its own threads and a guide
 * asked for beside one, and only those whose route promises one request with no tools.
 */
import { expect, it } from 'vitest'
import { admit, isPlan, type AdmissionEntry } from '../../src/mms/harness/oneShot/admission'

const facts = { tools: 'none_offered', attempts: 'one', isolation: 'verified', launch: 'in_process', audience: 'own_threads' }
const entry = {
  label: 'Local server', enabled: true, checked: true,
  route: () => ({ route: { id: 'pi-local', facts } }),
  model: () => ({ local: true }),
  identity: () => ({ instanceId: 'local', runtime: 'r' })
} as unknown as AdmissionEntry

it.each([['voice_learning', true], ['pr_guide', true], ['thread_title', false], ['bot_digest', false]] as const)('a local model may serve %s: %s', (op, may) => {
  expect(isPlan(admit(op, { kind: 'model', instanceId: 'local', model: 'small' }, { entry: () => entry }))).toBe(may)
})

it.each([
  ['one request with no tools', {}, true],
  ['tools of the agent\'s own', { tools: 'detected_on_report' }, false],
  ['retries below Mousse', { attempts: 'unenforced' }, false],
  ['config that may still load', { isolation: 'env_only' }, false]
])('asks a route with %s: %s', (_what, different, may) => {
  const other = { ...entry, model: () => ({}), route: () => ({ route: { id: 'other', facts: { ...facts, audience: 'any', ...different } } }) } as unknown as AdmissionEntry
  const admitted = (op: 'voice_learning' | 'thread_title') => isPlan(admit(op, { kind: 'model', instanceId: 'other', model: 'm' }, { entry: () => other }))
  expect(admitted('voice_learning')).toBe(may)
  expect(admitted('thread_title')).toBe(true)
})
