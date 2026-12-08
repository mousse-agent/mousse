/**
 * The version-only probe (plan PR 5 §5): it takes no runtime, so it cannot check a sign-in, start
 * the agent or list models; it runs the version flag and nothing else.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HarnessDriver } from '../../src/mms/harness/driver'
import { cliNames, instanceEnv } from '../../src/mms/harness/env'
import { observeHarnessSpawns } from '../../src/mms/harness/spawn'
import { probeVersion } from '../../src/mms/harness/status'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A fake CLI named `fakecli` whose every run executes `body` (JavaScript). */
function fakeCli(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-fakecli-'))
  dirs.push(dir)
  const script = join(dir, 'node_modules', 'fakecli', 'cli.js')
  mkdirSync(join(dir, 'node_modules', 'fakecli'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'fakecli', 'package.json'), JSON.stringify({ name: 'fakecli', bin: 'cli.js' }))
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`)
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'fakecli.cmd'), `@ECHO off\r\n"%~dp0\\node_modules\\fakecli\\cli.js" %*\r\n`)
  } else {
    writeFileSync(join(dir, 'fakecli'), `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`)
    chmodSync(join(dir, 'fakecli'), 0o755)
  }
  return dir
}

const forbidden = (what: string) => () => {
  throw new Error(`the version probe reached ${what}`)
}

/** A driver whose runtime would throw on every call the version probe must never make. */
const driver: HarnessDriver = {
  kind: 'claude',
  label: 'Fake CLI',
  binaryNames: cliNames('fakecli'),
  multiInstance: false,
  privateHome: false,
  canInstall: false,
  decodeConfig: () => ({ home: 'default' }),
  caps: forbidden('caps') as never,
  create: () => ({
    adapter: {} as never,
    configured: forbidden('configured'),
    models: forbidden('models'),
    auth: forbidden('auth'),
    handshake: forbidden('handshake'),
    refreshModels: forbidden('refreshModels'),
    runtimeFacts: forbidden('runtimeFacts'),
    stop: () => {}
  }),
  updateCommand: () => undefined
}
const throwingDriver: HarnessDriver = { ...driver, create: forbidden('driver.create') as never }

function recordSpawns() {
  const spawned: Array<{ command: string; args: string[]; purpose: string }> = []
  const stop = observeHarnessSpawns((entry) => spawned.push({ command: entry.command, args: entry.args, purpose: entry.purpose }))
  return { spawned, stop }
}

describe('probeVersion', () => {
  it('runs only the version flag, and reads the version', async () => {
    const dir = fakeCli(`if (process.argv[2] !== '--version') process.exit(9); console.log('fakecli 2.1.5')`)
    const env = instanceEnv({ instanceId: 'fake', driver: 'claude', configRevision: 0, searchPath: [dir] })
    const { spawned, stop } = recordSpawns()
    try {
      const found = await probeVersion({ driver: throwingDriver, env })
      expect(found).toMatchObject({ install: 'installed', runs: { state: 'yes' }, binary: { version: '2.1.5', source: 'path' } })
      expect(found.fingerprint).toMatchObject({ path: found.binary?.path })
    } finally {
      stop()
    }
    expect(spawned).toHaveLength(1)
    expect(spawned[0]).toMatchObject({ purpose: 'version' })
    expect(spawned[0]!.args.at(-1)).toBe('--version')
  })

  it('without a version flag the version is unknown and nothing is started', async () => {
    const dir = fakeCli(`process.exit(9)`)
    const env = instanceEnv({ instanceId: 'fake', driver: 'claude', configRevision: 0, searchPath: [dir] })
    const { spawned, stop } = recordSpawns()
    try {
      const found = await probeVersion({ driver: { ...throwingDriver, versionArgs: () => null }, env })
      expect(found).toMatchObject({ runs: { state: 'yes' }, note: 'No version flag' })
      expect(found.binary?.version).toBeUndefined()
    } finally {
      stop()
    }
    expect(spawned).toEqual([])
  })

  it('a managed install is read from its receipt, with no spawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-managed-'))
    dirs.push(dir)
    const binary = join(dir, 'agent')
    writeFileSync(binary, 'x')
    chmodSync(binary, 0o755)
    const env = instanceEnv({ instanceId: 'fake', driver: 'claude', configRevision: 0, searchPath: [] })
    const { spawned, stop } = recordSpawns()
    try {
      const found = await probeVersion({ driver: throwingDriver, env, managed: { path: binary, version: '2.1.0', receiptHash: 'c'.repeat(64) }, pinned: true })
      expect(found).toMatchObject({ binary: { source: 'managed', version: '2.1.0' }, receiptHash: 'c'.repeat(64) })
    } finally {
      stop()
    }
    expect(spawned).toEqual([])
  })
})
