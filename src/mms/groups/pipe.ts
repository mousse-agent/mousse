import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { FRAME_JSON, jsonFrame } from '../netEngine/helper/appChannel'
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
 * Whether this profile has a Spaces chat profile for the client to open. Hosted Groups also keep files in `groups/`,
 * so the folder alone is not enough: without `groups/profile.json` the client has nothing to load.
 */
export function groupProfileProvisioned(home: string): boolean {
  return !!home && isAbsolute(home) && installed(join(home, 'groups', 'profile.json'))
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
export function command(id: number, op: string, input: unknown) {
  const frame = jsonFrame({ id, op, input })
  if (frame.byteLength > limit + 4) throw new Error('Frame too large')
  return frame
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
