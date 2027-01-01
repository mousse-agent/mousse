import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { encodeFrame, FRAME_JSON, jsonFrame } from '../netEngine/helper/appChannel'
import { packagedBuild } from '../netEngine/limits'

export interface GroupChild extends EventEmitter {
  stdin: Writable
  stdout: Readable
  kill(signal?: NodeJS.Signals): boolean
}

const binary = process.platform === 'win32' ? 'mousse-spaces-client.exe' : 'mousse-spaces-client'

function installed(path: string): boolean {
  try {
    return isAbsolute(path) && lstatSync(path).isFile()
  } catch {
    return false
  }
}

// Only the application's resources or this checkout's staged native build.
// Never search a project, profile, working directory or PATH for an executable.
function findClient(): string | undefined {
  if (packagedBuild()) {
    const candidates: string[] = []
    const resources = (process as { resourcesPath?: string }).resourcesPath
    if (resources) candidates.push(join(resources, 'spaces-client', binary))
    if (/^mousse(?:-cli)?(?:\.exe)?$/iu.test(basename(process.execPath)))
      candidates.push(join(dirname(process.execPath), 'resources', 'spaces-client', binary))
    return candidates.find(installed)
  }
  const folder = dirname(fileURLToPath(import.meta.url))
  const match = folder.match(/[\\/](src[\\/]mms[\\/]groups|out[\\/](?:main(?:[\\/]chunks)?|cli))$/u)
  if (!match) return
  const root = resolve(folder, ...match[1].split(/[\\/]/u).map(() => '..'))
  if (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name !== 'mousse') return
  return join(root, 'native', 'spaces-client', 'target', 'package', binary)
}

/** Whether this app ships the chat Group client. Nothing is started to find out. */
export function groupClientInstalled(): boolean {
  try {
    const path = findClient()
    return !!path && installed(path)
  } catch {
    return false
  }
}

/**
 * Commits of mousse-spaces known to accept `hello.abilities` and `groups.watch { uncapped: true }`.
 * Neither has a dedicated CAPABILITIES entry or hello version at 79ce4b9e; older helpers reject the fields.
 * Guarded by `tests/mms/groups/transport.test.ts` so a SPACES_COMMIT bump cannot silently turn these off.
 * Remove this allowlist once mousse-spaces offers a hello-level marker.
 */
export const UNCAPPED_COMMITS: ReadonlySet<string> = new Set([
  '9fff7fde96b38ef9e90f966c0cead5686fcfd7e1f831a226c31e6b554f33d79a',
  '2036607df721101a3472a652d2f1f8c46e78cb351c321ec885abdb798000946d',
  '79ce4b9e327c2e864bfe4e2e929c558e09002b462005347d2155e32a1b8d18fd',
  '1f599b99703f48eded984ceeb17975651a580a140b92984ffe9df3b5311856bb',
  '668c55d3c1f5e7aadd1f8d9134d1883d3d14ae2831a2bc00219619853709d023',
  '636a5a9c66bfb323282d4bd073a3aa26772b7dfd8e4eeb21f7fddde4b26eec8d',
  '059d0229eee0339281a4be8173901189c94a92037b9b289af3094200b7f70d91',
  '83f54e317fe2066f3e9187d23965e9c3d3189ba32ee71220757b6d93c7604637'
])

/** Whether the bundled client's `SPACES_COMMIT` stamp supports `hello.abilities` and `groups.watch.uncapped`. */
export function groupClientSupportsUncapped(): boolean {
  try {
    const path = findClient()
    if (!path || !installed(path)) return false
    const stamp = readFileSync(join(dirname(path), 'SPACES_COMMIT'), 'utf8').trim()
    return UNCAPPED_COMMITS.has(stamp)
  } catch {
    return false
  }
}

/**
 * Whether this profile has a Spaces chat profile for the client to open. Hosted Groups also keep files in `groups/`,
 * so the folder alone is not enough: without `groups/profile.json` the client has nothing to load.
 */
export function groupProfileProvisioned(home: string): boolean {
  return !!home && isAbsolute(home) && installed(join(home, 'groups', 'profile.json'))
}

/** A local window can start the client before sign-in. This grants no trust.
 * A later Plus sign-in installs issuer keys with groups.issuers.set. */
export function provisionEmptyProfile(home: string): boolean {
  if (!home || !isAbsolute(home) || groupProfileProvisioned(home)) return false
  const dir = join(home, 'groups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) return false
  return publishExclusive(join(dir, 'profile.json'), JSON.stringify({
    version: 1, profileId: randomBytes(16).toString('hex')
  }))
}

/**
 * Whether this profile's chat profile pins Mousse Plus issuer keys. Without them the client refuses hosted Groups
 * (`unsupported`), so a new hosted create stays on HTTPS. Reads only the public `plusIssuers` list.
 */
export function groupProfileHasIssuers(home: string): boolean {
  if (!groupProfileProvisioned(home)) return false
  try {
    const profile = JSON.parse(readFileSync(join(home, 'groups', 'profile.json'), 'utf8')) as { plusIssuers?: unknown }
    return Array.isArray(profile?.plusIssuers) && profile.plusIssuers.length > 0
  } catch {
    return false
  }
}

/**
 * Writes a hosted-only chat profile (issue #3287 D3, mousse-spaces S11b): `{version, profileId, plusIssuers}` with no
 * private server. Only when none exists; an existing profile is never changed here. Owner-only folder and file.
 */
export function provisionHostedProfile(home: string, issuers: readonly string[]): boolean {
  if (!home || !isAbsolute(home) || groupProfileProvisioned(home)) return false
  if (!issuers.length || issuers.length > 8 || !issuers.every((key) => /^04[0-9a-f]{128}$/u.test(key))) return false
  const dir = join(home, 'groups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  // Rule 3: public keys only.
  const profile = { version: 1, profileId: randomBytes(16).toString('hex'), plusIssuers: [...issuers] }
  return publishExclusive(join(dir, 'profile.json'), JSON.stringify(profile))
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code

export type WriteFn = (fd: number, buffer: Uint8Array, offset: number, length: number) => number

/** Writes every byte, looping over short writes; a write that makes no progress fails. Then syncs. */
function writeFully(fd: number, bytes: Uint8Array, write: WriteFn) {
  let offset = 0
  while (offset < bytes.length) {
    const written = write(fd, bytes, offset, bytes.length - offset)
    if (!Number.isInteger(written) || written <= 0) throw new Error('short write')
    offset += written
  }
  fsyncSync(fd)
}

function writeAll(path: string, bytes: Uint8Array, write: WriteFn) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFully(fd, bytes, write)
  } finally {
    closeSync(fd)
  }
}

/**
 * Publishes a complete file at `path` only if nothing is there, never replacing a file that appeared meanwhile:
 * written whole to a temporary file, then hard-linked into place (`EEXIST` when taken). Where links are not
 * supported, an exclusive create (`wx`) is written and synced instead, and removed again if that write fails.
 * False when `path` already exists.
 */
export function publishExclusive(path: string, data: string, write: WriteFn = writeSync): boolean {
  const bytes = Buffer.from(data, 'utf8')
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeAll(temporary, bytes, write)
    try {
      linkSync(temporary, path)
      return true
    } catch (error) {
      if (errno(error) === 'EEXIST') return false
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK'].includes(errno(error) ?? '')) throw error
    }
  } finally {
    try {
      unlinkSync(temporary)
    } catch {
      /* not written */
    }
  }
  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (error) {
    if (errno(error) === 'EEXIST') return false
    throw error
  }
  // Only a file this call created is removed again.
  try {
    try {
      writeFully(fd, bytes, write)
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    unlinkSync(path)
    throw error
  }
}

// Capabilities apply to the entire profile. Keep invitations available if another server can issue one.
// The native client checks the selected Group's own address when making the invitation.
export function groupServerLocalOnly(home: string): boolean {
  try {
    const profile = JSON.parse(readFileSync(join(home, 'groups', 'profile.json'), 'utf8')) as {
      address?: string
      servers?: { address: string }[]
      plusIssuers?: string[]
    }
    if (profile.plusIssuers?.length) return false
    const addresses = (profile.servers ?? []).map((server) => server.address)
    if (profile.address) addresses.push(profile.address)
    return addresses.length > 0 && addresses.every(localOnly)
  } catch {
    return false
  }
}

function localOnly(address: unknown): boolean {
  if (typeof address !== 'string') return false
  // The URL parser writes any IPv4 or IPv6 spelling in one canonical form (`[0:0:0:0:0:0:0:1]` becomes `[::1]`).
  let host: string
  try {
    host = new URL(`https://${address}`).hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  } catch {
    return false
  }
  return /^127\./u.test(host) || /^169\.254\./u.test(host) || host === '::1' || /^fe[89ab][0-9a-f]:/u.test(host)
}

// Provisioning owns the directory and its contents. MMS never reads the keys.
export function spawnGroupClient(home: string): GroupChild | undefined {
  const path = findClient()
  if (!path || !installed(path) || !groupProfileProvisioned(home)) return
  const cwd = join(home, 'groups')
  const stat = lstatSync(cwd)
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) return
  return spawn(path, ['stdio'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
    windowsHide: true,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}
  })
}

const limit = 262144
// UTF-16 units of input in one piece. At most three bytes each, escaped or not, so a piece always fits a frame.
const PIECE = 40_000

/**
 * The bytes of one request. `replyParts`: the client may answer in several frames, each a piece of the result's JSON
 * (`groups.reply.parts`). `requestParts`: it takes an input too large for one frame the same way (`groups.request.parts`).
 */
export function command(id: number, op: string, input: unknown, { replyParts = false, requestParts = false } = {}): Uint8Array {
  const parts = replyParts ? { parts: true } : {}
  // Measured before it is framed: a frame of its own takes far less than the largest save.
  const whole = Buffer.from(JSON.stringify({ id, op, input, ...parts }))
  if (whole.byteLength < limit) return encodeFrame(FRAME_JSON, whole)
  if (!requestParts) throw new Error('Frame too large')
  const text = JSON.stringify(input)
  const frames: Uint8Array[] = []
  for (let from = 0; from < text.length; ) {
    let end = Math.min(from + PIECE, text.length)
    // Never cut a character in two.
    if (/[\ud800-\udbff]/.test(text[end - 1])) end -= 1
    frames.push(jsonFrame({ id, op, part: text.slice(from, end), n: frames.length, more: end < text.length, ...parts }))
    from = end
  }
  return Buffer.concat(frames)
}

// The network helper framing is shared, but this pipe admits only bounded JSON.
export class Replies {
  private readonly bytes = Buffer.allocUnsafe(limit + 4)
  private used = 0
  private target = 4

  push(chunk: Buffer, accept: (reply: unknown) => void): void {
    let offset = 0
    while (offset < chunk.length) {
      const take = Math.min(this.target - this.used, chunk.length - offset)
      chunk.copy(this.bytes, this.used, offset, offset + take)
      this.used += take
      offset += take
      if (this.used !== this.target) continue
      if (this.target === 4) {
        const size = this.bytes.readUInt32BE()
        if (size < 3 || size > limit) throw new Error('Invalid frame length')
        this.target = size + 4
        continue
      }
      if (this.bytes[4] !== FRAME_JSON) throw new Error('Invalid frame type')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        this.bytes.subarray(5, this.target)
      )
      this.bytes.fill(0, 0, this.target)
      this.used = 0
      this.target = 4
      accept(JSON.parse(text))
    }
  }
}
