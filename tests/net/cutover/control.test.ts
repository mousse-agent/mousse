import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { productBuild } from '../../support/build'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})
function temporary(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-control-legacy-')))
  roots.push(root)
  return root
}

describe('retired Control backend files', () => {
  it('retired CLI commands fail before daemon creation or credential changes', async () => {
    const bundle = (await productBuild()).entry
    const root = temporary(),
      home = join(root, 'home')
    mkdirSync(home)
    const original = Buffer.from('retired credential file')
    mkdirSync(join(home, 'control'))
    writeFileSync(join(home, 'control', 'credentials.enc'), original)
    const before = readdirSync(home)
    for (const argv of [
      ['control', 'connect'],
      ['connections', 'pair'],
      ['login', '--token', 'legacy-alias']
    ]) {
      const result = spawnSync(process.execPath, [bundle, '--home', home, ...argv], {
        cwd: root,
        env: { ...process.env, MOUSSE_HOME: home },
        encoding: 'utf8',
        timeout: 15_000
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('retired Control Protocol 2.0')
      expect(readdirSync(home)).toEqual(before)
      expect(readFileSync(join(home, 'control', 'credentials.enc')).equals(original)).toBe(true)
      expect(readdirSync(join(home, 'control'))).toEqual(['credentials.enc'])
    }
  }, 65_000)

  it('`logout` alone says it was removed, with a non-zero exit; chat text that starts with it is not refused', async () => {
    const bundle = (await productBuild()).entry
    const root = temporary(),
      home = join(root, 'home')
    mkdirSync(home)
    const result = spawnSync(process.execPath, [bundle, '--home', home, 'logout'], {
      cwd: root,
      env: { ...process.env, MOUSSE_HOME: home },
      encoding: 'utf8',
      timeout: 15_000
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('logout was removed. Sign out of Mousse ID in Settings → Devices.')
    const { parseArgs } = await import('../../../src/cli/parseArgs')
    expect(parseArgs(['logout']).command).toBe('logout')
    expect(parseArgs(['logout', 'of', 'the', 'old', 'server']).command).toBeNull()
    expect(parseArgs(['logout now']).command).toBeNull()
  }, 65_000)
})
