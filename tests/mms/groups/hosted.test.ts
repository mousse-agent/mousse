import { describe, expect, it } from 'vitest'
import { decodeCbor, encodeCbor } from '../../../src/mms/groups/hosted/cbor'
import { engineSpacesTransport } from '../../../src/mms/groups/hosted/engineTransport'

describe('hosted CBOR', () => {
  it('refuses non-canonical CBOR', () => {
    expect(() => decodeCbor(Uint8Array.from([0x18, 0x01]))).toThrow()
    expect(() => decodeCbor(Uint8Array.from([0xa2, 0x02, 0x00, 0x01, 0x00]))).toThrow()
    expect(() => decodeCbor(Uint8Array.from([0x00, 0x00]))).toThrow()
  })
})

describe('Spaces transport', () => {
  const engine = (answer: (op: string, fields: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
    const helper = { request: (op: string, fields: Record<string, unknown> = {}) => answer(op, fields) }
    return {
      currentHelper: () => helper,
      plus: { linked: () => true, view: () => ({ plus: { linkedAccount: 'ana@example.com' } }) }
    }
  }
  const helperError = (code: string) => Object.assign(new Error(code), { details: { helper: code } })

  it('stays off with an older helper and on when the helper knows plus.spaces', async () => {
    const older = engineSpacesTransport(engine(async () => Promise.reject(helperError('unknown_op'))))
    expect(await older.available()).toBe(false)
    const newer = engineSpacesTransport(engine(async () => Promise.reject(helperError('invalid'))))
    expect(await newer.available()).toBe(true)
  })

  it('posts base64 CBOR and refuses bodies over 16384 bytes before the helper sees them', async () => {
    const calls: Record<string, unknown>[] = []
    const transport = engineSpacesTransport(
      engine(async (_op, fields) => {
        calls.push(fields)
        return { status: 200, body: Buffer.from(encodeCbor(new Map([[1, 'x']]))).toString('base64') }
      })
    )
    const reply = await transport.post('status', Uint8Array.from([0xa0]))
    expect(reply.status).toBe(200)
    expect(calls[0]).toEqual({ route: 'status', body: 'oA==' })
    await expect(transport.post('reserve', new Uint8Array(16385))).rejects.toMatchObject({ code: 'too_large' })
    expect(calls).toHaveLength(1)
  })

  it('maps helper failures to fixed codes', async () => {
    const transport = engineSpacesTransport(engine(async () => Promise.reject(helperError('not_linked'))))
    await expect(transport.post('reserve', new Uint8Array(1))).rejects.toMatchObject({ code: 'not_linked' })
  })
})
