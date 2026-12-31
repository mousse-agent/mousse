import {
  chmodSync, copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  unlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  provisionGroupGoogleClient, readGroupGoogleClient
} from '../../../src/mms/groups/runtime/googleCalendarClient'
import type { SecretCodec } from '../../../src/mms/providers/secretCodec'

const dirs: string[] = []
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'group-google-client-'))
  dirs.push(root)
  return root
}
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true })
})

const installed = { client_id: '123-group.apps.googleusercontent.com', client_secret: 'GOCSPX-synthetic' }
const client = JSON.stringify({ installed })
// Synthetic reversible codec for file and failure semantics only.
const codec: SecretCodec = {
  osProtected: () => true, canEncrypt: () => true,
  encrypt: plain => Buffer.from(plain).reverse(),
  decrypt: sealed => Buffer.from(sealed).reverse().toString()
}

it('keeps only the Desktop client, scoped to the original private directory', () => {
  const root = directory()
  expect(readGroupGoogleClient(root, codec)).toBeUndefined()
  provisionGroupGoogleClient(root, codec, JSON.stringify({ installed: {
    ...installed, project_id: 'group-project', auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token', redirect_uris: ['http://localhost'],
    auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs'
  } }))
  expect(readGroupGoogleClient(root, codec)).toBe(client)
  const names = readdirSync(root)
  expect(names).toHaveLength(1)
  const path = join(root, names[0]!)
  expect(readFileSync(path).includes(installed.client_secret)).toBe(false)
  const other = directory()
  copyFileSync(path, join(other, names[0]!))
  expect(readGroupGoogleClient(other, codec)).toBeUndefined()
  writeFileSync(path, client)
  expect(readGroupGoogleClient(root, codec)).toBeUndefined()
  expect(() => provisionGroupGoogleClient(root, codec, client)).toThrow()
  expect(readFileSync(path, 'utf8')).toBe(client)
})

it('rejects mixed clients, tokens, ambiguous fields and endpoint overrides without exposing input', () => {
  const root = directory()
  for (const bad of [
    '', client.slice(0, -1), client.repeat(2000), JSON.stringify({ web: installed }),
    JSON.stringify({ installed, web: installed }), JSON.stringify({ installed, refresh_token: 'synthetic' }),
    '{"installed":{},' + client.slice(1),
    ...[{ client_id: 'wrong' }, { client_secret: 'GOCSPX-' }, { client_secret: ' GOCSPX-synthetic' },
      { access_token: 'synthetic' }, { redirect_uris: ['https://example.test'] },
      { token_uri: 'https://example.test' }].map(extra => JSON.stringify({ installed: { ...installed, ...extra } }))
  ]) {
    expect(() => provisionGroupGoogleClient(root, codec, bad)).toThrow('Group Google client could not be provisioned')
  }
  expect(readdirSync(root)).toEqual([])
})

it('fails closed across vault loss and recovers without replacing the encrypted file', () => {
  const root = directory()
  const unavailable = [
    { osProtected: undefined }, { osProtected: () => false }, { plainAtRest: true },
    { canEncrypt: () => false }, { decrypt: () => null },
    { decrypt: () => { throw new Error(installed.client_secret) } }
  ]
  for (const override of [...unavailable, { encrypt: () => null },
    { encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }]) {
    expect(() => provisionGroupGoogleClient(root, { ...codec, ...override }, client)).toThrow(
      'Group Google client could not be provisioned')
  }
  expect(readdirSync(root)).toEqual([])
  provisionGroupGoogleClient(root, codec, client)
  for (const override of unavailable) expect(readGroupGoogleClient(root, { ...codec, ...override })).toBeUndefined()
  expect(readGroupGoogleClient(root, codec)).toBe(client)
})

it('keeps the first complete import when two owner sign-ins compete', () => {
  const root = directory()
  const competing = { ...codec, encrypt(value: string) {
    provisionGroupGoogleClient(root, codec, client)
    return codec.encrypt(value)
  } }
  expect(() => provisionGroupGoogleClient(root, competing, client.replace('123-group', '456-other'))).toThrow()
  expect(readGroupGoogleClient(root, codec)).toBe(client)
  expect(readdirSync(root)).toHaveLength(1)
})

it('discards a late vault result if protection ends while importing or reading', () => {
  const root = directory()
  let protectedNow = true
  const interrupted = {
    ...codec, osProtected: () => protectedNow,
    decrypt(bytes: Buffer) {
      protectedNow = false
      return codec.decrypt(bytes)
    }
  }
  expect(() => provisionGroupGoogleClient(root, interrupted, client)).toThrow()
  expect(readdirSync(root)).toEqual([])
  provisionGroupGoogleClient(root, codec, client)
  protectedNow = true
  expect(readGroupGoogleClient(root, interrupted)).toBeUndefined()
  expect(readGroupGoogleClient(root, codec)).toBe(client)
})

it('refuses missing roots, linked files and widened access until privacy is restored', () => {
  const root = directory()
  expect(() => provisionGroupGoogleClient(join(root, 'missing'), codec, client)).toThrow()
  provisionGroupGoogleClient(root, codec, client)
  const path = join(root, readdirSync(root)[0]!)
  const alias = join(root, 'alias')
  linkSync(path, alias)
  expect(readGroupGoogleClient(root, codec)).toBeUndefined()
  unlinkSync(alias)
  if (process.platform !== 'win32') {
    for (const [name, mode] of [[root, 0o700], [path, 0o600]] as const) {
      chmodSync(name, mode | 0o044)
      expect(readGroupGoogleClient(root, codec)).toBeUndefined()
      chmodSync(name, mode)
    }
  }
  expect(readGroupGoogleClient(root, codec)).toBe(client)
})
