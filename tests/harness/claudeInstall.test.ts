/**
 * Mousse's install of Claude Code: only the release Anthropic's manifest names ever runs, and nothing is left behind.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claudePlatform, installClaudeCode, installedInstead } from '../../src/mms/harness/claude/nativeInstall'
import type { InstanceEnv } from '../../src/mms/harness/env'

const BINARY = 'the claude program'
const SUM = createHash('sha256').update(BINARY).digest('hex')
const RELEASES = 'https://downloads.claude.ai/claude-code-releases'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'claude-install-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function install(answers: Record<string, string>, code = 0) {
  const asked: string[] = []
  const staging = join(root, 'install')
  const run = vi.fn(async (_env: InstanceEnv, _purpose: string, command: string, args: string[]) => {
    expect(readFileSync(command, 'utf8')).toBe(BINARY)
    expect(args).toEqual(['install'])
    return { code, stdout: '', stderr: '', timedOut: false }
  })
  const done = installClaudeCode({
    env: {} as InstanceEnv,
    staging,
    platform: 'linux-x64',
    onProgress: () => {},
    signal: new AbortController().signal,
    fetch: (async (url: string | URL) => {
      const path = String(url).slice(RELEASES.length + 1)
      asked.push(path)
      return answers[path] === undefined ? new Response('', { status: 404 }) : new Response(answers[path])
    }) as typeof fetch,
    run: run as never
  })
  return { done, run, asked, staging }
}
const release = (checksum = SUM) => ({
  latest: '2.1.358\n',
  '2.1.358/manifest.json': JSON.stringify({ platforms: { 'linux-x64': { binary: 'claude', checksum } } }),
  '2.1.358/linux-x64/claude': BINARY
})

describe('installing Claude Code', () => {
  it('runs the newest release’s own installer and deletes the download', async () => {
    const { done, run, staging } = install(release())
    await done
    expect(run).toHaveBeenCalledTimes(1)
    expect(existsSync(staging)).toBe(false)
  })

  it('never runs a download that differs from the manifest', async () => {
    const { done, run, staging } = install(release('0'.repeat(64)))
    await expect(done).rejects.toThrow('damaged')
    expect(run).not.toHaveBeenCalled()
    expect(existsSync(staging)).toBe(false)
  })

  it('asks for nothing more when a web page answers in place of the version', async () => {
    const { done, asked } = install({ latest: '<!doctype html><title>Sign in to this network</title>' })
    await expect(done).rejects.toThrow('did not answer')
    expect(asked).toEqual(['latest'])
  })

  it('says so when the release has nothing for this computer, or its own setup fails', async () => {
    await expect(install({ ...release(), '2.1.358/manifest.json': '{"platforms":{}}' }).done).rejects.toThrow('not available for this computer')
    await expect(install(release(), 1).done).rejects.toThrow('ended with code 1')
  })

  it('is what the entry runs from then on when another copy comes first on PATH, and changes nothing when it is found itself', () => {
    const env = { HOME: root }
    const broken = join(root, 'claude')
    writeFileSync(broken, '')
    expect(installedInstead(broken, env, 'linux')).toBeUndefined()
    const bin = join(root, '.local', 'bin'), installed = join(bin, 'claude')
    mkdirSync(bin, { recursive: true })
    writeFileSync(installed, '')
    expect(installedInstead(broken, env, 'linux')).toBe(installed)
    expect(installedInstead(installed, env, 'linux')).toBeUndefined()
    symlinkSync(installed, join(root, 'link'))
    expect(installedInstead(join(root, 'link'), env, 'linux')).toBeUndefined()
  })

  it('names each system as the manifest does', () => {
    expect(claudePlatform('win32', 'arm64', () => false)).toBe('win32-arm64')
    expect(claudePlatform('darwin', 'arm64', () => true)).toBe('darwin-arm64')
    expect(claudePlatform('linux', 'x64', () => false)).toBe('linux-x64')
    expect(claudePlatform('linux', 'x64', (path) => path.includes('musl-x86_64'))).toBe('linux-x64-musl')
  })
})
