/**
 * A new profile uses nothing the computer is signed in to until a person adds it there. The real service runs on a
 * made-up home; `claude`, `codex` and `agy` are stand-ins that write down every start, with Claude Code signed in.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSharedShellPath } from '../src/mms/harness/shellPath'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { MousseMainService } from '../src/mms/MousseMainService'
import { createInstallationPaths, createProfilePaths } from '../src/mms/profiles/paths'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { InstanceSnapshot } from '../src/shared/harness/status'

let root: string
let log: string
let service: MousseMainService | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-new-profile-'))
  log = join(root, 'starts.log')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const signedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })
  for (const [program, body] of [['claude', `[ "$1" = auth ] && echo '${signedIn}' || echo 2.1.300`], ['codex', 'echo "Logged in using ChatGPT"'], ['agy', 'echo 1.6.1']] as const) {
    writeFileSync(join(bin, program), `#!/bin/sh\necho ${program} >> '${log}'\n${body}\n`)
    chmodSync(join(bin, program), 0o755)
  }
  vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`)
  vi.stubEnv('HOME', root)
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
  setSharedShellPath({ entries: [], source: 'failed' })
})

afterEach(async () => {
  await service?.stop()
  service = undefined
  setSharedShellPath(undefined)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const home = () => join(root, 'home')
const start = async () => (service = await MousseMainService.create({ homeDir: home(), repoRoot: root, headless: true }))
const starts = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])

/** What the window reads as it opens and on the Providers and Usage pages. */
async function shown(mms: MmsProfileServices) {
  const context = { mms, globalSequence: () => 0, connection: undefined } as unknown as HandlerContext
  const { snapshots } = await dispatchMethod(context, 'providers.snapshots', { scope: { kind: 'device' } }) as { snapshots: InstanceSnapshot[] }
  const { options } = await dispatchMethod(context, 'settings.getOptions', {}) as { options: { llmProviders: unknown[] } }
  const { providers } = await dispatchMethod(context, 'providers.getUsage', {}) as { providers: unknown[] }
  return { entries: Object.fromEntries(snapshots.map((entry) => [entry.instanceId, entry.enabled.device ? entry.auth.state : 'off'])), models: options.llmProviders.length, usage: providers.length }
}
const NOTHING = { entries: {}, models: 0, usage: 0 }

// The stand-ins are scripts with a `#!` line, which Windows does not start.
describe.skipIf(process.platform === 'win32')('a new profile', () => {
  it('the first of an installation and one made later list nothing and start no agent; an agent added in one is in that one only', async () => {
    const main = await start()
    const host = main.getInstallationHost()!
    const other = await host.getProfileServices(host.manager.create({ displayName: 'Other', slug: 'other' }).id)
    expect(await shown(main)).toEqual(NOTHING)
    expect(await shown(other)).toEqual(NOTHING)
    expect(starts()).toEqual([])

    await other.harness!.instances.add({ driver: 'claude' })
    await other.harness!.instances.recheck('claude')
    expect((await shown(other)).entries).toEqual({ claude: 'signed_in' })

    // Neither provider listing (including bot eligibility) may start checks on a Settings visit.
    const context = { mms: other, connection: { clientType: 'gui' }, globalSequence: () => 0 } as unknown as HandlerContext
    const options = async (view?: string) => (await dispatchMethod(context, 'settings.getOptions', { view }) as { options: import('../src/shared/settings').SettingsOptions }).options
    const full = await options()
    const connections = await dispatchMethod(context, 'providers.speechConnections', {})
    expect(full.llmProviders.length).toBeGreaterThan(0)
    const checks = vi.spyOn(other.harness!, 'llmProviders')
    const snapshots = vi.spyOn(other.harness!.instances, 'snapshots')
    try {
      const cached = await options('cached')
      expect(cached.llmProviders).toEqual(full.llmProviders)
      expect(cached.botProviders).toEqual(full.botProviders)
      expect((await options('speech')).voiceModels).toEqual(full.voiceModels)
      expect(await dispatchMethod(context, 'providers.speechConnections', { view: 'cached' })).toEqual(connections)
      expect(checks).not.toHaveBeenCalled()
      expect(snapshots).not.toHaveBeenCalled()
    } finally {
      checks.mockRestore()
      snapshots.mockRestore()
    }
    expect(await shown(main)).toEqual(NOTHING)
  })

  it('a profile from before keeps the agents it has', async () => {
    const first = await start()
    const id = first.profileId
    await first.stop()
    const conf = createProfilePaths(createInstallationPaths(home()), id).mousseConf
    const saved = JSON.parse(readFileSync(conf, 'utf8'))
    saved.providers = { ...saved.providers, instances: { claude: { driver: 'claude', enabled: true }, codex: { driver: 'codex', enabled: false } }, instancesSeedVersion: 1 }
    writeFileSync(conf, JSON.stringify(saved))

    const main = await start()
    await main.harness!.instances.recheck('claude')
    expect((await shown(main)).entries).toEqual({ claude: 'signed_in', codex: 'off' })
  })
})
