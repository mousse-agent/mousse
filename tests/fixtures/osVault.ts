import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { SecretCodec } from '../../src/mms/providers/secretCodec'

/** An OS vault as `safeStorage` gives it, with a key of its own. `state` is read at each use, so a test can lock it. */
export function osVault(state: { answers?: boolean; protects?: boolean } = {}): SecretCodec {
  const key = randomBytes(32)
  return {
    encryptionRequired: true,
    canEncrypt: () => true,
    osProtected: () => state.protects !== false,
    encrypt(plain) {
      if (state.answers === false) return null
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    decrypt(stored) {
      if (state.answers === false) return null
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, stored.subarray(0, 12))
        decipher.setAuthTag(stored.subarray(-16))
        return Buffer.concat([decipher.update(stored.subarray(12, -16)), decipher.final()]).toString('utf8')
      } catch {
        return null
      }
    }
  }
}
