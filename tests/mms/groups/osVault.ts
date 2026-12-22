import type { SecretCodec } from '../../../src/mms/providers/secretCodec'

/** An OS vault: XOR stands in for its cipher, so that the text itself is nowhere in what it returns. */
export const osVault = (on: { now: boolean }): SecretCodec => {
  const xor = (bytes: Buffer) => Buffer.from(bytes.map((b) => b ^ 0x5a))
  return {
    osProtected: () => on.now,
    encrypt: (plain: string) => (on.now ? xor(Buffer.from(plain)) : null),
    decrypt: (sealed: Buffer) => (on.now ? xor(sealed).toString() : null)
  } as SecretCodec
}
