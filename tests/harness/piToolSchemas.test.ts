import { describe, expect, it } from 'vitest'
import { piRpcProfileOptions, type PiProfileAuth } from '../../src/mms/harness/drivers/pi/profile'
import { piRuntimePaths } from '../../src/mms/harness/pi/launch'

// What Pi's model reads of Mousse's tools: `clientRequestId` is Pi's own call id on every call, so the model is not
// asked for one. The Mousse MCP server's listing (every other runtime) still declares it. A value the model sends anyway
// is dropped by the extension before Pi checks it (`piExtension.test.ts`).

const RETRY_KEY = { type: 'string', description: 'Reuse only to retry the same call.' }
const listed = [
  { name: 'thread_send', description: 'Send.', class: 'mutation', inputSchema: { type: 'object', properties: { message: { type: 'string' }, clientRequestId: RETRY_KEY }, required: ['message'] } },
  { name: 'computer_use', description: 'Use an app.', class: 'mutation', inputSchema: { type: 'object', properties: { tool: { type: 'string' }, clientRequestId: RETRY_KEY }, additionalProperties: false } },
  { name: 'task_list', description: 'List tasks.', class: 'read', inputSchema: { type: 'object', properties: {} } }
]

describe('Mousse tools as Pi’s model reads them', () => {
  it('declare no clientRequestId, and keep every other field as the registry lists it', () => {
    const auth = { has: () => true, storedApiKey: () => undefined, models: { getModels: () => [] }, credentials: { get: () => undefined } } as unknown as PiProfileAuth
    const options = piRpcProfileOptions({ auth: () => auth, runtime: piRuntimePaths(process.platform === 'win32' ? 'C:\\mousse' : '/mousse'), env: {}, registry: () => ({ listForTurn: () => listed as never }) })!
    const [send, use, tasks] = options.mousseTools!('t1', 'r1')
    expect(send!.inputSchema).toEqual({ type: 'object', properties: { message: { type: 'string' } }, required: ['message'] })
    expect(use!.inputSchema).toEqual({ type: 'object', properties: { tool: { type: 'string' } }, additionalProperties: false })
    expect(tasks!.inputSchema).toEqual(listed[2]!.inputSchema)
    // The registry's own listing, which the Mousse MCP server sends, is unchanged.
    expect(listed[0]!.inputSchema.properties).toHaveProperty('clientRequestId')
    expect(listed[1]!.inputSchema.properties).toHaveProperty('clientRequestId')
  })
})
