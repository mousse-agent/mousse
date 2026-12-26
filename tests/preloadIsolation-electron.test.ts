/** A window's page reaches Mousse only through the production preload: no Node, no owner token, its own profile only. */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { defaultAgentSettings } from '../src/shared/agents/defaults'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

it('keeps Node, the owner token and other profiles away from a window\'s page', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'preload-isolation-'))), home = join(root, 'home')
  const main = await MousseMainService.create({ homeDir: home, repoRoot: root, headless: true, ownerKind: 'test' })
  const manager = main.getInstallationHost()!, first = manager.getDefaultProfileId()
  const second = manager.manager.create({ displayName: 'Second', slug: 'second' }).id
  const services = await main.getProfileServices(first)
  await main.getProfileServices(second)
  services.platform.agentDefinitions.createDraft({ settings: defaultAgentSettings({ name: 'First only', slug: 'first-only' }), systemPrompt: 'FIRST PROFILE CANARY' })
  await main.start()
  const ownerToken = main.getOwnerLease()!.owner.token
  const server = new MmsProtocolServer({ mms: main, ownerToken, version: 'preload-isolation' }), endpoint = await server.start()
  try {
    const bundle = join(root, 'main.cjs'), preload = join(root, 'preload.cjs'), evidence = join(root, 'evidence.json'), config = join(root, 'config.json')
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    await build({ entryPoints: [resolve('tests/fixtures/preload-isolation-electron.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'silent' })
    await build({ entryPoints: [resolve('src/preload/index.ts')], outfile: preload, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
    writeFileSync(config, JSON.stringify({ home, endpoint, ownerToken, preload, evidence, userData: join(root, 'electron'), first, second }), { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_PRELOAD_CONFIG: config, MOUSSE_HOME: home }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron as unknown as string, [bundle, ...OFF_THE_DESKTOP], { env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 45_000, killSignal: 'SIGKILL' })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000) })
    const code = await new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('exit', done) })
    expect(code, stderr).toBe(0)
    const text = readFileSync(evidence, 'utf8'), seen = JSON.parse(text)
    expect(seen.exposed).toEqual({ bridge: true, node: false, ownerToken: false })
    expect(JSON.stringify(seen.first.value)).toContain('First only')
    expect(seen.second.value).toBeDefined()
    expect(JSON.stringify(seen.second.value)).not.toContain('First only')
    expect(seen.otherProfile).toEqual({ code: 'profile_mismatch' })
    expect(seen.notAllowed).toEqual({ code: 'platform_method_not_allowed' })
    expect(text).not.toContain(ownerToken)
  } finally {
    await server.stop()
    await main.stop()
    rmSync(root, { recursive: true, force: true })
  }
}, 80_000)
