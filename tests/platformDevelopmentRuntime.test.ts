import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { developmentRuntime, developmentDaemonInvocation } from '../scripts/development-runtime.mjs'

const fixture = mkdtempSync(join(tmpdir(), 'mousse-platform-dev-'))
const first = join(fixture, 'first')
const second = join(fixture, 'second')
const shared = join(fixture, 'shared')
mkdirSync(first)
mkdirSync(second)
mkdirSync(join(shared, '.mousse-dev'), { recursive: true })
writeFileSync(join(shared, '.mousse-dev', 'dev.json'), JSON.stringify({ useGlobalHome: true }))
afterAll(() => {
  const rel = relative(realpathSync(tmpdir()), realpathSync(fixture))
  if (!rel.startsWith('mousse-platform-dev-') || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Unsafe fixture cleanup')
  rmSync(fixture, { recursive: true, force: true })
})

describe('worktree development runtime', () => {
  it('isolates all mutable development roots and keeps the same checkout stable', () => {
    const a = developmentRuntime(first, {})
    const b = developmentRuntime(second, {})
    expect(developmentRuntime(first, {})).toEqual(a)
    for (const key of ['homeDir', 'electronUserData', 'browserRoot', 'artifactRoot']) expect(a[key]).not.toBe(b[key])
    expect(a.homeDir).toBe(join(realpathSync(first), '.mousse-dev', 'runtime'))
    expect(a.electronUserData.startsWith(a.homeDir)).toBe(true)
    expect(a.rendererPort).toBeGreaterThanOrEqual(5100)
    expect(a.rendererPort).toBeLessThan(6000)
  })
})

it('rejects a shared global development home before starting processes', () => {
  expect(() => developmentRuntime(first, { MOUSSE_HOME: join(homedir(), '.mousse') })).toThrow('Development cannot share')
})

it("rejects the account's own global home when HOME points elsewhere, before any daemon is stopped", () => {
  // A scratch HOME (as an agent's run sets) and the real home inherited in MOUSSE_HOME. Only paths are compared.
  vi.stubEnv('HOME', join(fixture, 'scratch-home'))
  vi.stubEnv('USERPROFILE', join(fixture, 'scratch-home'))
  try {
    const env = { MOUSSE_HOME: join(userInfo().homedir, '.mousse') }
    expect(() => developmentRuntime(first, env)).toThrow('Development cannot share')
    // dev.mjs and dev-mms.mjs build this first, so neither reaches a service stop or start.
    expect(() => developmentDaemonInvocation(first, env)).toThrow('Development cannot share')
    expect(() => developmentRuntime(first, { MOUSSE_HOME: join(fixture, 'scratch-home', '.mousse') })).toThrow('Development cannot share')
  } finally {
    vi.unstubAllEnvs()
  }
})
