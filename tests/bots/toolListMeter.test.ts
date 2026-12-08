import { describe, expect, it } from 'vitest'
import { meterToolList } from '../../src/mms/bots/activation/toolListMeter'

const schema = { type: 'object', properties: { text: { type: 'string' }, clientRequestId: { type: 'string', description: 'Retry key.' } } }
const tools = [
  { name: 'send', description: 'Send a message.', inputSchema: schema, class: 'messaging' },
  { name: 'secret', description: 'Hidden tool.', inputSchema: schema, class: 'messaging', hidden: true as const }
] as never

describe('meterToolList', () => {
  it('counts only declared tools', () => {
    expect(meterToolList(tools, false).count).toBe(1)
  })

  it('measures Pi’s schema without clientRequestId', () => {
    const plain = meterToolList(tools, false).chars
    const pi = meterToolList(tools, true).chars
    const piSchema = { type: 'object', properties: { text: { type: 'string' } } }
    expect(pi).toBe('send'.length + 'Send a message.'.length + JSON.stringify(piSchema).length)
    expect(plain).toBeGreaterThan(pi)
  })
})
