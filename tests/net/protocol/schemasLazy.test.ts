import { describe, expect, it, vi } from 'vitest'

// The validators in src/shared/net/schemas.ts compile on first call, not when the module loads.
describe('protocol validators compiled on first use', () => {
  it('report errors from the very first call, and clear them after a valid one', async () => {
    vi.resetModules()
    const { validateWireMessage, validateEnvelope } = await import('../../../src/shared/net/schemas')
    expect(validateWireMessage.errors).toBeNull()
    expect(validateWireMessage({ t: 'tunnel.open' })).toBe(false)
    expect(validateWireMessage.errors?.length).toBeGreaterThan(0)
    expect(validateEnvelope({})).toBe(false)
    expect(validateEnvelope.errors?.length).toBeGreaterThan(0)
    expect(validateWireMessage({ t: 'tunnel.credit', tunnel: '0123456789abcdef0123456789abcdef', bytes: 1 })).toBe(true)
    expect(validateWireMessage.errors).toBeNull()
  })

  it('compiles every schema without error, as loading the module used to', async () => {
    const schemas = await import('../../../src/shared/net/schemas')
    for (const kind of Object.keys(schemas.signedDocumentSchemas)) expect(schemas.validateSignedDocument(kind as never, {})).toBe(false)
    for (const type of Object.keys(schemas.eventBodySchemas)) expect(typeof schemas.validateEventBody(type, {})).toBe('boolean')
    expect(schemas.validateStreamDescriptor({})).toBe(false)
    expect(schemas.classifyWireMessage({ t: 'no.such.type' })).toBe('unknown')
  })

  it('compiles every lazy check up front for a service about to take messages', async () => {
    const schemas = await import('../../../src/shared/net/schemas')
    const expected = 3 + Object.keys(schemas.signedDocumentSchemas).length + Object.keys(schemas.eventBodySchemas).length
    expect(schemas.compileProtocolValidators()).toBe(expected)
  })
})
