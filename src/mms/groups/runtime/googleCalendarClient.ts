import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync, type Stats
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { checkGoogleKey, GOOGLE_CLIENT_SECRET_PREFIX } from '../../../shared/extensions/accountKeys'
import { fsyncDirectorySync } from '../../data/AtomicFs'
import { parseBoundedJsonDocument } from '../../net/sync/codec'
import type { SecretCodec } from '../../providers/secretCodec'

const file = 'group-google-desktop.sealed'
const maxBytes = 64 * 1024

function check(value: unknown): asserts value {
  if (!value) throw new Error('Group Google client unavailable')
}

function protectedRoot(root: string, codec: SecretCodec): string {
  check(isAbsolute(root) && codec.osProtected?.() === true && !codec.plainAtRest && codec.canEncrypt())
  const info = lstatSync(root)
  check(info.isDirectory() && privateToUser(info))
  return realpathSync.native(root)
}

function privateToUser(info: Stats) {
  // The trusted host creates the root with an inheritable private ACL on Windows.
  return process.platform === 'win32' || (info.uid === process.getuid?.() && !(info.mode & 0o077))
}

// Accept the downloaded Desktop wrapper only. Never let metadata select
// another endpoint or carry an account, grant or token into this store.
function desktop(json: string): string {
  check(typeof json === 'string' && json.length <= maxBytes)
  const data = parseBoundedJsonDocument(Buffer.from(json), maxBytes, 64) as Record<string, unknown>
  check(data && Object.keys(data).length === 1 && Object.hasOwn(data, 'installed'))
  const app = data.installed as Record<string, unknown>
  check(app && typeof app === 'object' && !Array.isArray(app))
  for (const [name, value] of Object.entries(app)) {
    switch (name) {
      case 'client_id':
      case 'client_secret': break
      case 'project_id': check(typeof value === 'string' && /^[a-z0-9-]+$/.test(value)); break
      case 'auth_uri': check(value === 'https://accounts.google.com/o/oauth2/auth' ||
        value === 'https://accounts.google.com/o/oauth2/v2/auth'); break
      case 'token_uri': check(value === 'https://oauth2.googleapis.com/token'); break
      case 'auth_provider_x509_cert_url': check(value === 'https://www.googleapis.com/oauth2/v1/certs'); break
      case 'redirect_uris': check(Array.isArray(value) && value.length === 1 && value[0] === 'http://localhost'); break
      default: check(false)
    }
  }
  const key = checkGoogleKey({ keyJson: json })
  check(key.ok && key.clientId === app.client_id && key.clientSecret === app.client_secret &&
    /^[A-Za-z0-9_-]+$/.test(key.clientSecret) && key.clientSecret !== GOOGLE_CLIENT_SECRET_PREFIX)
  return JSON.stringify({ installed: { client_id: key.clientId, client_secret: key.clientSecret } })
}

/** Trusted host only. A competing import, even from a second process, must
 * never replace the client behind an existing consent or grant. */
export function provisionGroupGoogleClient(root: string, codec: SecretCodec, json: string): void {
  try {
    const dir = protectedRoot(root, codec)
    const plain = JSON.stringify([file, dir, desktop(json)])
    const bytes = codec.encrypt(plain)
    check(bytes && bytes.length > 0 && bytes.length <= maxBytes && !bytes.equals(Buffer.from(plain)) &&
      codec.decrypt(bytes) === plain && protectedRoot(root, codec) === dir)
    const path = join(dir, file)
    const temporary = path + '.' + randomUUID() + '.tmp'
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, bytes)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      check(protectedRoot(root, codec) === dir)
      // A rename could overwrite a competing import. Require atomic no-replace.
      linkSync(temporary, path)
    } finally {
      unlinkSync(temporary)
    }
    fsyncDirectorySync(dir)
  } catch {
    throw new Error('Group Google client could not be provisioned')
  }
}

export function readGroupGoogleClient(root: string, codec: SecretCodec): string | undefined {
  try {
    const dir = protectedRoot(root, codec)
    const path = join(dir, file)
    const info = lstatSync(path)
    check(info.isFile() && info.nlink === 1 && privateToUser(info) && info.size > 0 && info.size <= maxBytes)
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(fd)
      check(opened.dev === info.dev && opened.ino === info.ino && opened.size === info.size &&
        opened.nlink === 1 && privateToUser(opened))
      const bytes = readFileSync(fd)
      const plain = codec.decrypt(bytes)
      check(plain && !bytes.equals(Buffer.from(plain)) && protectedRoot(root, codec) === dir)
      const row: unknown = JSON.parse(plain)
      check(Array.isArray(row) && row.length === 3 && row[0] === file && row[1] === dir)
      return desktop(row[2])
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}
