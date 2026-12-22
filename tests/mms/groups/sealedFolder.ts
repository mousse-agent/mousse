import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'

/** An OS vault as one OS account on one computer has it. Another `user` cannot open what it sealed. */
export function osVault(user = 'me', state: { protected: boolean } = { protected: true }): SecretCodec & { asked: number } {
  const key = createHash('sha256').update(user).digest()
  const codec = {
    asked: 0,
    canEncrypt: () => true,
    osProtected: () => (codec.asked++, state.protected),
    encrypt(plain: string) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    decrypt(stored: Buffer) {
      try {
        return gcm(key, stored).toString('utf8')
      } catch {
        return null
      }
    }
  }
  return codec
}

function gcm(key: Buffer, sealed: Buffer, bound?: string) {
  const open = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 })
  if (bound !== undefined) open.setAAD(Buffer.from(bound))
  open.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([open.update(sealed.subarray(12, -16)), open.final()])
}

const names = (root: string) => {
  try {
    return readdirSync(root)
  } catch {
    return []
  }
}

/** What someone with the folder and this OS vault can read, by the written format and not by the code under test. */
export function readable(root: string, codec: SecretCodec): { path: string; id: string; text: string }[] {
  if (!names(root).includes('key')) return []
  const saved = codec.decrypt(readFileSync(join(root, 'key')))
  if (!saved) return []
  const { account, key } = JSON.parse(saved) as { account: string; key: string }
  return names(root).flatMap((name) => {
    try {
      const plain = gcm(Buffer.from(key, 'base64'), readFileSync(join(root, name)), `mousse-groups/message-cache/v1\0${account}\0${name}`)
      const [id, text] = JSON.parse(plain.toString('utf8')) as [string, string]
      return [{ path: join(root, name), id, text }]
    } catch {
      return []
    }
  })
}
