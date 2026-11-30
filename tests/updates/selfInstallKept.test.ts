/**
 * A kept version (the one kept for Roll back, or one staged before) is used again only while it still is the release
 * it was checked as: its record names the release file and its SHA-256, and the unpacked tree still matches the digest
 * taken right after unpacking. Anything else is downloaded and checked again, and nothing of a changed folder runs.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readReleaseRecord } from '../../src/mms/updates/selfInstall/integrity'
import type { RunOptions } from '../../src/mms/updates/selfInstall/installer'
import { LinuxInstaller } from '../../src/mms/updates/selfInstall/linuxInstaller'
import { readJournal, writeJournal } from '../../src/mms/updates/selfInstall/linuxLayout'
import { checksumsName, linuxAssetName } from '../../src/mms/updates/selfInstall/releaseAssets'

/** A release file: the program's content an unpack writes out (the test's `--appimage-extract`). */
const release = (version: string) => Buffer.from(`program of ${version}\n`)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

let server: Server
let base = ''
const served: string[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const match = /^\/download\/v([^/]+)\/(.+)$/u.exec(decodeURIComponent(req.url ?? ''))
    if (!match) return void res.writeHead(404).end()
    const [, version, name] = match as unknown as [string, string, string]
    served.push(name)
    const asset = linuxAssetName(version, 'cli', 'x64')
    if (name === asset) return void res.writeHead(200).end(release(version))
    if (name === checksumsName(version)) return void res.writeHead(200).end(`${sha(release(version))}  ${asset}\n`)
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(() => server.close())

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-kept-'))
  const root = join(dir, 'cli')
  mkdirSync(root)
  const probes: string[] = []
  // `--appimage-extract` writes the release file's content out as the program; `--version` reads it back.
  const run = async (command: string, args: string[], options: RunOptions): Promise<string> => {
    if (args.includes('--appimage-extract')) {
      mkdirSync(join(options.cwd!, 'squashfs-root'), { recursive: true })
      writeFileSync(join(options.cwd!, 'squashfs-root', 'mousse-cli'), readFileSync(command))
      chmodSync(join(options.cwd!, 'squashfs-root', 'mousse-cli'), 0o755)
      return ''
    }
    probes.push(command)
    const version = /program of (\S+)/u.exec(readFileSync(command, 'utf8'))?.[1]
    return `mousse-cli ${version ?? 'unknown'}\n`
  }
  const installer = (current: string) =>
    new LinuxInstaller(
      { root, version: current, flavor: 'cli', arch: 'x64', exe: 'mousse-cli', launcher: join(dir, 'launcher') },
      { feed: { releasesUrl: `${base}/releases`, fileUrl: (v, n) => `${base}/download/v${v}/${n}` }, run, freeBytes: () => Number.MAX_SAFE_INTEGER, lock: () => () => undefined }
    )
  return { dir, root, probes, installer }
}

describe('the kept version', () => {
  it('is used as kept while it still matches its release, and checked before anything of it runs', async () => {
    const { dir, root, probes, installer } = setup()
    try {
      // 0.1.0 runs; 0.2.0 is installed through the release, which records what it unpacked.
      expect(await installer('0.1.0').prepare('0.2.0')).toEqual({ ok: true })
      expect(readReleaseRecord(join(root, '0.2.0'))).toMatchObject({ version: '0.2.0', asset: linuxAssetName('0.2.0', 'cli', 'x64'), sha256: sha(release('0.2.0')), tree: expect.any(String) })
      // Now 0.2.0 runs and 0.1.0 (installed by hand: no record) is the one kept.
      writeJournal(root, { previous: '0.1.0' })
      mkdirSync(join(root, '0.1.0', 'squashfs-root'), { recursive: true })
      writeFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'program of 0.1.0 (by hand)\n')
      const now = installer('0.2.0')
      expect(now.rollbackVersion()).toBe('0.1.0')
      served.length = 0
      probes.length = 0
      // No record: it is downloaded again, checked, and replaces the folder; nothing of the old folder ran.
      expect(await now.prepare('0.1.0', {}, undefined, { rollback: true })).toEqual({ ok: true })
      expect(served).toContain(linuxAssetName('0.1.0', 'cli', 'x64'))
      expect(readFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'utf8')).toBe('program of 0.1.0\n')
      expect(probes.every((probe) => !probe.includes(join(root, '0.1.0')))).toBe(true)
      // Kept and unchanged: used as it is, with no download.
      served.length = 0
      expect(await now.prepare('0.1.0', {}, undefined, { rollback: true })).toEqual({ ok: true })
      expect(served).toEqual([])
      // Changed since (one byte of its program): never run; downloaded and checked again.
      writeFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'program of 0.1.0 (changed)\n')
      probes.length = 0
      expect(await now.prepare('0.1.0', {}, undefined, { rollback: true })).toEqual({ ok: true })
      expect(served).toContain(linuxAssetName('0.1.0', 'cli', 'x64'))
      expect(readFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'utf8')).toBe('program of 0.1.0\n')
      expect(probes).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is the only older version a rollback takes, and a failed download leaves it as it was', async () => {
    const { dir, root, installer } = setup()
    try {
      writeJournal(root, { previous: '0.1.0' })
      mkdirSync(join(root, '0.1.0', 'squashfs-root'), { recursive: true })
      writeFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'by hand\n')
      const now = installer('0.2.0')
      expect(await now.prepare('0.0.5', {}, undefined, { rollback: true })).toMatchObject({ ok: false, error: 'version_unavailable', detail: expect.stringContaining('0.1.0') })
      // Without `rollback`, an older version is no update at all.
      expect(await now.prepare('0.1.0')).toMatchObject({ ok: false, error: 'version_unavailable' })
      // Its release can't be had (here: no SHA256SUMS for it): the kept folder stays untouched.
      const offline = new LinuxInstaller(
        { root, version: '0.2.0', flavor: 'cli', arch: 'x64', exe: 'mousse-cli', launcher: join(dir, 'launcher') },
        { feed: { releasesUrl: `${base}/releases`, fileUrl: (v, n) => `${base}/nothing/${v}/${n}` }, freeBytes: () => Number.MAX_SAFE_INTEGER, lock: () => () => undefined }
      )
      expect((await offline.prepare('0.1.0', {}, undefined, { rollback: true })).ok).toBe(false)
      expect(readFileSync(join(root, '0.1.0', 'squashfs-root', 'mousse-cli'), 'utf8')).toBe('by hand\n')
      expect(existsSync(join(root, '0.1.0'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a prepared version at the switch', () => {
  it('is checked again under the install lock before anything switches or runs: bytes changed since prepare are refused', async () => {
    const { dir, root, probes, installer } = setup()
    try {
      const launcher = join(dir, 'launcher')
      const before = `#!/bin/sh\n# mousse-managed manual\nexec "${join(root, '0.1.0', 'squashfs-root', 'mousse-cli')}" "$@"\n`
      writeFileSync(launcher, before)
      const running = installer('0.1.0')
      expect(await running.prepare('0.2.0')).toEqual({ ok: true })
      // Changed after it was checked (one byte of its program), before the switch.
      writeFileSync(join(root, '0.2.0', 'squashfs-root', 'mousse-cli'), 'program of 0.2.0 (changed)\n')
      probes.length = 0
      await expect(running.activate('0.2.0', 'update')).rejects.toThrow(/no longer matches what was checked; prepare it again/)
      // Nothing journaled, the launcher untouched, nothing of it ran.
      expect(readJournal(root).pending).toBeUndefined()
      expect(readFileSync(launcher, 'utf8')).toBe(before)
      expect(probes).toEqual([])
      // Prepared again: it is downloaded and checked again, and the switch goes ahead (a POSIX launcher).
      expect(await running.prepare('0.2.0')).toEqual({ ok: true })
      if (process.platform === 'win32') return
      const switched = await running.activate('0.2.0', 'update')
      switched.release()
      expect(readJournal(root).pending).toMatchObject({ from: '0.1.0', to: '0.2.0' })
      expect(readFileSync(launcher, 'utf8')).toContain(join(root, '0.2.0', 'squashfs-root', 'mousse-cli'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
