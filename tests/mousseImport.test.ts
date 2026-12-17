/**
 * Mousse localstaging's first-launch import (`src/mms/profiles/mousseImport`). A throwaway normal Mousse home on disk
 * holds every kind of thing a real one does; the import runs into a real localstaging profile (its `mousse.conf`
 * through the real settings store). The rows prove the claim's parts where a person would see them broken: what lands
 * in the localstaging profile, what never does, the normal profile's bytes, and the question asked once.
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { applyMousseImport, type MousseImportTarget } from '../src/mms/profiles/mousseImport/apply'
import { MOUSSE_IMPORT_RECORD, MousseImportService } from '../src/mms/profiles/mousseImport/MousseImportService'
import { findNormalMousseProfile, readMousseImportPlan, type NormalMousseProfile } from '../src/mms/profiles/mousseImport/plan'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { APP_FLAVOURS } from '../src/shared/appFlavour'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function dir(name: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `mousse-import-${name}-`)))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

const PROFILE_ID = '93102e05-b47d-43e6-9521-178d230e953c'
const WALLPAPER_USED = 'a'.repeat(64)
const WALLPAPER_UNUSED = 'b'.repeat(64)
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/**
 * A normal Mousse home as a real one is laid out: the things the import may take beside every kind of thing it must
 * never take. `projects` are folders outside the home.
 */
function normalHome(): { home: string; profileRoot: string; projects: { kept: string; gone: string; checkout: string } } {
  const root = dir('normal')
  const home = join(root, '.mousse')
  const profileRoot = join(home, 'profiles', PROFILE_ID)
  const kept = join(root, 'code', 'website')
  const gone = join(root, 'code', 'deleted')
  const checkout = join(root, 'code', 'website-checkout')
  mkdirSync(kept, { recursive: true })
  mkdirSync(checkout, { recursive: true })
  write(join(home, 'installation.json'), JSON.stringify({
    schemaVersion: 2,
    defaultProfileId: PROFILE_ID,
    profiles: [{ id: PROFILE_ID, slug: 'default', status: 'active', rootRelativePath: `profiles/${PROFILE_ID}` }]
  }))
  write(join(home, 'mousse.conf'), JSON.stringify({ version: 1, mms: { autostart: true, logLevel: 'debug' }, features: { publish: true } }))
  write(join(profileRoot, 'mousse.conf'), JSON.stringify({
    version: 1,
    settings: {
      profile: { ownerAddress: { name: 'Sam', invitation: null, setupShown: true } },
      appearance: {
        theme: 'dark',
        accentColor: '#ff8800',
        interfaceFont: { source: 'google', family: 'Inter' },
        chatWidth: 'wide',
        userTheme: 'user-mine',
        userThemes: [{ id: 'user-mine', name: 'Mine', base: 'dark', accent: '', colors: {}, css: '', wallpaper: { id: WALLPAPER_USED, type: 'image/png', fit: 'cover' } }],
        notAnAppearanceKey: 'dropped'
      },
      shortcuts: { 'thread.new': 'CommandOrControl+Alt+K' },
      permissions: { defaultMode: 'bypass' },
      agentAccess: { computerUse: true },
      guardrails: { chainPauseAt: 99 },
      storage: { worktreeFolder: { path: '/somewhere/worktrees', id: 'w1' } },
      runs: { keepAwake: true },
      errorReports: { enabled: true, anonymous: false },
      integrations: {
        skills: { enabled: true, enabledSkills: ['mousse-profile:humanize'], enableForMainAgent: true, enableForAgents: { codex: false } },
        mcp: { enabled: true, enabledServers: ['mousse:whatsapp'] }
      },
      title: { llmProvider: 'pi', model: 'title-model', instanceId: 'pi:openrouter' },
      botModel: { llmProvider: 'claude', model: 'bot-model' }
    },
    providers: {
      llmProvider: 'claude',
      model: 'claude-opus',
      instanceId: 'claude',
      instances: {
        claude: { driver: 'claude', enabled: true, config: { binaryPath: '/opt/claude', telemetry: 'off', signedOutInMousse: true, vendorMirror: 'x' } },
        'pi:openrouter': { driver: 'pi', enabled: true },
        'claude:bot-runner': { driver: 'claude', enabled: true, config: { home: 'private', profile: 'locked' } },
        'pi:old': { driver: 'pi', enabled: false, config: { movedTo: 'codex' } },
        'pi:gone': { driver: 'pi', enabled: true }
      },
      removedInstances: ['pi:gone'],
      modelPrefs: { 'pi:openrouter': { hidden: ['m-hidden'], order: ['m-first'], favorites: ['m-star'], custom: [] } }
    },
    agents: {
      enabled: { mousse: true, 'claude-code': true },
      llmProvider: { mousse: 'claude' },
      model: { mousse: 'claude-opus' },
      headless: { mousse: false },
      permissionFlags: { 'claude-code': true }
    },
    scheduled: { enabled: true, jobs: [{ id: 'job-1', name: 'Nightly', prompt: 'run', schedule: { kind: 'cron', cron: '0 0 * * *' }, enabled: true }] }
  }))
  write(join(profileRoot, 'projects.json'), JSON.stringify([
    { id: 'p1', name: 'website', path: kept, createdAt: '2026-12-01T00:00:00.000Z', order: 0 },
    { id: 'p2', name: 'deleted', path: gone, createdAt: '2026-12-01T00:00:00.000Z', order: 1 },
    { id: 'p3', name: 'checkout', path: checkout, checkoutOf: 'p1', createdAt: '2026-12-01T00:00:00.000Z', order: 2 },
    { id: 'p4', name: 'inside', path: join(home, 'worktrees', 'x'), createdAt: '2026-12-01T00:00:00.000Z', order: 3 }
  ]))
  write(join(profileRoot, 'integrations', 'skills', 'humanize', 'SKILL.md'), '# Humanize\n')
  write(join(profileRoot, 'integrations', 'skills', 'humanize', 'notes', 'tone.md'), 'plain words\n')
  symlinkSync(join(home, 'auth.json'), join(profileRoot, 'integrations', 'skills', 'humanize', 'secret-link'))
  write(join(profileRoot, 'integrations', 'skills', 'not-a-skill', 'README.md'), 'no SKILL.md\n')
  write(join(profileRoot, 'integrations', 'mcp.json'), JSON.stringify({ servers: { whatsapp: { env: { TOKEN: 'mcp-secret' } } } }))
  write(join(profileRoot, 'wallpapers', `${WALLPAPER_USED}.png`), PNG)
  write(join(profileRoot, 'wallpapers', `${WALLPAPER_UNUSED}.png`), PNG)
  write(join(profileRoot, 'wallpapers', `${WALLPAPER_USED}.c1.w1280.webp`), 'display copy')
  const localPackage = join(root, 'packages', 'my-ext')
  mkdirSync(localPackage, { recursive: true })
  const authority = { permissions: [], localCommands: [], remoteOrigins: [], secretSlots: [], filesystem: [], network: [] }
  write(join(profileRoot, 'extensions', 'installed.json'), JSON.stringify({
    schemaVersion: 1,
    extensions: {
      'mousse.gmail': { extensionId: 'mousse.gmail', version: '1.0.1', status: 'ready', source: { kind: 'registry', registryId: 'official' }, approvedAuthority: authority },
      'me.local': { extensionId: 'me.local', version: '0.1.0', status: 'ready', source: { kind: 'local', path: localPackage }, approvedAuthority: authority },
      'me.off': { extensionId: 'me.off', version: '0.1.0', status: 'disabled', source: { kind: 'registry', registryId: 'official' }, approvedAuthority: authority }
    }
  }))
  write(join(profileRoot, 'extensions', 'secrets', 'mousse.gmail.json'), JSON.stringify({ refresh: 'gmail-refresh-token' }))
  // What must never come across.
  write(join(home, 'auth.json'), JSON.stringify({
    anthropic: { type: 'oauth', refresh: 'rotating-refresh-token', access: 'access-token', expires: 1 },
    openrouter: { type: 'api_key', key: 'sk-or-secret' }
  }))
  write(join(home, 'mms.owner.json'), JSON.stringify({ pid: 1 }))
  write(join(profileRoot, 'bots', 'bot-1', 'manifest.json'), JSON.stringify({ id: 'bot-1' }))
  write(join(profileRoot, 'scheduled', 'jobs.json'), JSON.stringify({ jobs: [] }))
  write(join(profileRoot, 'automations', 'a1.json'), '{}')
  write(join(profileRoot, 'thread-wakes.json'), '[]')
  write(join(profileRoot, 'monitors.json'), '[]')
  write(join(profileRoot, 'threads', 't1.json'), '{}')
  write(join(profileRoot, 'computer-identity', 'identity.json'), JSON.stringify({ privateKey: 'identity-key' }))
  write(join(profileRoot, 'net', 'keys.json'), JSON.stringify({ privateKey: 'net-key' }))
  write(join(profileRoot, 'net-engine', 'plus.json'), JSON.stringify({ session: 'plus-session' }))
  write(join(profileRoot, 'chats', 'groups.json'), '{}')
  write(join(profileRoot, 'providers', 'codex', 'auth.json'), JSON.stringify({ refresh_token: 'codex-refresh' }))
  write(join(profileRoot, 'secrets', 'mcp-oauth', 'x.json'), '{}')
  // A SQLite database with its WAL: it is never opened.
  write(join(profileRoot, 'thread-index.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4080, 1)]))
  write(join(profileRoot, 'thread-index.db-wal'), Buffer.alloc(64, 2))
  return { home, profileRoot, projects: { kept, gone, checkout } }
}

/** Every file under `root` with its sha-256 and every link with its target. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (path: string): void => {
    for (const name of readdirSync(path)) {
      const child = join(path, name)
      const info = lstatSync(child)
      const key = relative(root, child)
      if (info.isSymbolicLink()) out[key] = 'link'
      else if (info.isDirectory()) {
        out[`${key}/`] = `dir ${(info.mode & 0o777).toString(8)}`
        walk(child)
      } else out[key] = `${createHash('sha256').update(readFileSync(child)).digest('hex')} ${(info.mode & 0o777).toString(8)} ${info.mtimeMs}`
    }
  }
  walk(root)
  return out
}

/** A localstaging profile as the daemon opens it: its `mousse.conf` behind the real settings store. */
function localstagingProfile() {
  const root = dir('localstaging')
  const profileRoot = join(root, 'profiles', 'p')
  mkdirSync(profileRoot, { recursive: true })
  const installation = MousseConfigStore.loadInstallation(root)
  const config = MousseConfigStore.loadProfile(profileRoot, installation)
  return { profileRoot, settings: new SettingsStore(config) }
}

interface Calls {
  added: unknown[]
  configured: Array<[string, unknown]>
  enabled: Array<[string, boolean]>
  prefs: Array<[string, unknown]>
  projects: string[]
  wallpapers: string[]
  extensions: unknown[]
}

/** The localstaging profile's services, with provider entries, projects, wallpapers and extensions recorded. */
function targetFor(profileRoot: string, settings: SettingsStore, seeded: Record<string, { driver: string; enabled: boolean }> = { claude: { driver: 'claude', enabled: true } }) {
  const calls: Calls = { added: [], configured: [], enabled: [], prefs: [], projects: [], wallpapers: [], extensions: [] }
  const target: MousseImportTarget = {
    profileRoot,
    setSettings: (update) => {
      settings.set(update)
    },
    instances: {
      list: async () => seeded,
      add: async (input) => {
        calls.added.push(input)
        if (input.driver === 'pi') return `pi:${input.config?.provider}`
        return `${input.driver}:${input.slug ?? 'added'}`
      },
      configure: async (id, patch) => { calls.configured.push([id, patch]) },
      setEnabled: async (id, enabled) => { calls.enabled.push([id, enabled]) },
      setModelPrefs: async (id, patch) => { calls.prefs.push([id, patch]) }
    },
    openProject: (path) => { calls.projects.push(path) },
    importWallpaper: async (path) => { calls.wallpapers.push(path) },
    installedExtensions: async () => [],
    installExtension: async (request) => { calls.extensions.push(request) }
  }
  return { target, calls }
}

function source(home: string): NormalMousseProfile {
  const found = findNormalMousseProfile({ env: {}, homedir: join(home, '..'), accountHomedir: '/nonexistent-account-home' })
  if (!found) throw new Error('normal profile not found')
  return found
}

describe('what comes across (the allow-list)', () => {
  it('the look, shortcuts, skills switches and model choices land in the localstaging profile; every other setting keeps its default', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const defaults = local.settings.get()
    const { target } = targetFor(local.profileRoot, local.settings)
    await applyMousseImport(readMousseImportPlan(source(normal.home)), target)

    const saved = local.settings.get()
    expect(saved.appearance).toMatchObject({ theme: 'dark', accentColor: '#ff8800', chatWidth: 'wide', userTheme: 'user-mine', interfaceFont: { source: 'google', family: 'Inter' } })
    expect(saved.appearance.userThemes.map((theme) => theme.id)).toEqual(['user-mine'])
    expect(saved.appearance).not.toHaveProperty('notAnAppearanceKey')
    expect(saved.shortcuts).toMatchObject({ 'thread.new': 'CommandOrControl+Alt+K' })
    expect(saved.integrations.skills).toMatchObject({ enabled: true, enabledSkills: ['mousse-profile:humanize'], enableForAgents: { codex: false } })
    expect(saved.provider).toMatchObject({ llmProvider: 'claude', model: 'claude-opus', instanceId: 'claude' })
    expect(saved.title).toMatchObject({ model: 'title-model', instanceId: 'pi:openrouter' })
    expect(saved.agents.model).toMatchObject({ mousse: 'claude-opus' })

    // Not on the allow-list: each stays at this app's default.
    expect(saved.permissions).toEqual(defaults.permissions)
    expect(saved.agentAccess).toEqual(defaults.agentAccess)
    expect(saved.guardrails).toEqual(defaults.guardrails)
    expect(saved.storage).toEqual(defaults.storage)
    expect(saved.runs).toEqual(defaults.runs)
    expect(saved.errorReports).toEqual(defaults.errorReports)
    expect(saved.integrations.mcp).toEqual(defaults.integrations.mcp)
    expect(saved.botModel).toEqual(defaults.botModel)
    expect(saved.agents.permissionFlags).toEqual(defaults.agents.permissionFlags)
    expect(saved.profile.ownerAddress?.name ?? null).toBeNull()
    const conf = JSON.parse(readFileSync(join(local.profileRoot, 'mousse.conf'), 'utf8'))
    expect(conf.scheduled?.jobs ?? []).toEqual([])
  })

  it('providers come with their non-secret settings and hidden models; bot-only, moved and removed entries stay', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target, calls } = targetFor(local.profileRoot, local.settings)
    const result = await applyMousseImport(readMousseImportPlan(source(normal.home)), target)

    // `claude` is seeded here already: it takes the settings. `pi:openrouter` is added under the same id.
    expect(calls.configured).toEqual([['claude', { binaryPath: '/opt/claude', telemetry: 'off' }]])
    expect(calls.added).toEqual([{ driver: 'pi', config: { provider: 'openrouter' } }])
    expect(calls.prefs).toEqual([['pi:openrouter', { hidden: ['m-hidden'], order: ['m-first'], favorites: ['m-star'], custom: [] }]])
    expect(result.providers.brought.sort()).toEqual(['claude', 'pi:openrouter'])
    const touched = JSON.stringify([calls.added, calls.configured, calls.enabled])
    for (const left of ['claude:bot-runner', 'pi:old', 'pi:gone', 'signedOutInMousse', 'vendorMirror', 'locked', 'movedTo']) expect(touched).not.toContain(left)
  })

  it('a model choice whose provider did not come is left at the default', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const defaults = local.settings.get()
    const { target } = targetFor(local.profileRoot, local.settings)
    target.instances!.add = async () => { throw new Error('unknown provider') }
    const result = await applyMousseImport(readMousseImportPlan(source(normal.home)), target)
    expect(result.providers.notBrought).toEqual([{ instanceId: 'pi:openrouter', reason: 'unknown provider' }])
    expect(local.settings.get().title).toEqual(defaults.title)
    expect(local.settings.get().provider).toMatchObject({ instanceId: 'claude' })
  })

  it('projects come as paths: a folder that is gone, a linked checkout and a folder inside the Mousse home stay', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target, calls } = targetFor(local.profileRoot, local.settings)
    const result = await applyMousseImport(readMousseImportPlan(source(normal.home)), target)
    expect(calls.projects).toEqual([normal.projects.kept])
    expect(result.projects).toEqual({ brought: 1, missing: 1 })
  })

  it('skills are copied as files, without links; extensions are installed again from where they came from; wallpapers the themes use come', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target, calls } = targetFor(local.profileRoot, local.settings)
    await applyMousseImport(readMousseImportPlan(source(normal.home)), target)

    const skill = join(local.profileRoot, 'integrations', 'skills', 'humanize')
    expect(tree(skill)).toMatchObject({ 'SKILL.md': expect.any(String), 'notes/tone.md': expect.any(String) })
    expect(Object.keys(tree(skill))).not.toContain('secret-link')
    expect(readFileSync(join(skill, 'notes', 'tone.md'), 'utf8')).toBe('plain words\n')
    expect(readdirSync(join(local.profileRoot, 'integrations', 'skills'))).toEqual(['humanize'])

    expect(calls.extensions).toEqual([
      { source: 'local', path: expect.stringContaining('my-ext'), approvedAuthority: expect.any(Object) },
      { source: 'registry', registryId: 'official', extensionId: 'mousse.gmail', version: '1.0.1', approvedAuthority: expect.any(Object) }
    ])
    expect(calls.wallpapers).toEqual([join(normal.profileRoot, 'wallpapers', `${WALLPAPER_USED}.png`)])
  })
})

describe('what never comes across', () => {
  it('no sign-in, key, bot, schedule, automation, wake-up, monitor, thread, pairing, Group, Plus or identity file lands in the localstaging profile', async () => {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target, calls } = targetFor(local.profileRoot, local.settings)
    const result = await applyMousseImport(readMousseImportPlan(source(normal.home)), target)

    const files = tree(local.profileRoot)
    for (const left of ['auth.json', 'bots/', 'scheduled/', 'automations/', 'thread-wakes.json', 'monitors.json', 'threads/', 'computer-identity/', 'net/', 'net-engine/', 'chats/', 'providers/', 'secrets/', 'thread-index.db', 'extensions/', 'integrations/mcp.json', 'mms.owner.json'])
      expect(Object.keys(files)).not.toContain(left)
    // No secret of the normal profile reaches the localstaging profile's files or any service call.
    const written = Object.keys(files).filter((path) => !path.endsWith('/')).map((path) => readFileSync(join(local.profileRoot, path), 'utf8')).join('\n')
    const sent = JSON.stringify(calls)
    for (const secret of ['rotating-refresh-token', 'access-token', 'sk-or-secret', 'gmail-refresh-token', 'identity-key', 'net-key', 'plus-session', 'codex-refresh', 'mcp-secret', 'Nightly', 'bot-1']) {
      expect(written).not.toContain(secret)
      expect(sent).not.toContain(secret)
    }
    expect(result.keys).toEqual({ brought: 0, state: 'not_brought' })
  })

  it('the normal profile is only read: every file, folder and link is byte-for-byte as it was, times included', async () => {
    const normal = normalHome()
    const before = tree(join(normal.home, '..'))
    const local = localstagingProfile()
    const { target } = targetFor(local.profileRoot, local.settings)
    const service = new MousseImportService({
      profileRoot: local.profileRoot,
      flavour: () => APP_FLAVOURS.localstaging,
      findSource: () => source(normal.home),
      target: () => target
    })
    service.status()
    await service.answer('bring')
    expect(tree(join(normal.home, '..'))).toEqual(before)
  })
})

describe('finding the normal profile', () => {
  it.each([
    ['$HOME/.mousse', (home: string) => ({ env: {}, homedir: join(home, '..'), accountHomedir: '/nonexistent' })],
    ['the account home when $HOME moved', (home: string) => ({ env: {}, homedir: '/nonexistent', accountHomedir: join(home, '..') })],
    ['MOUSSE_IMPORT_FROM_HOME', (home: string) => ({ env: { MOUSSE_IMPORT_FROM_HOME: home }, homedir: '/nonexistent', accountHomedir: '/nonexistent' })]
  ])('is found through %s', (_label, options) => {
    const normal = normalHome()
    expect(findNormalMousseProfile(options(normal.home))).toEqual({ home: normal.home, profileId: PROFILE_ID, profileRoot: normal.profileRoot })
  })

  it.each([
    ['no installation.json', (home: string) => rmSync(join(home, 'installation.json'))],
    ['a default profile outside the home', (home: string) => write(join(home, 'installation.json'), JSON.stringify({ defaultProfileId: PROFILE_ID, profiles: [{ id: PROFILE_ID, rootRelativePath: '../../elsewhere' }] }))],
    ['a default profile id that is not one', (home: string) => write(join(home, 'installation.json'), JSON.stringify({ defaultProfileId: '../x', profiles: [] }))]
  ])('is not found with %s', (_label, spoil) => {
    const normal = normalHome()
    spoil(normal.home)
    expect(findNormalMousseProfile({ env: {}, homedir: join(normal.home, '..'), accountHomedir: '/nonexistent' })).toBeUndefined()
  })
})

describe('asked once', () => {
  function service(options: { flavour?: 'mousse' | 'localstaging'; found?: boolean } = {}) {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target, calls } = targetFor(local.profileRoot, local.settings)
    let imports = 0
    const svc = new MousseImportService({
      profileRoot: local.profileRoot,
      flavour: () => APP_FLAVOURS[options.flavour ?? 'localstaging'],
      findSource: () => (options.found === false ? undefined : source(normal.home)),
      target: () => {
        imports += 1
        return target
      },
      now: () => new Date('2026-12-17T12:00:00.000Z')
    })
    return { svc, local, calls, imports: () => imports }
  }

  it.each([
    ['Mousse itself', { flavour: 'mousse' as const }],
    ['a computer with no Mousse profile', { found: false }]
  ])('%s never asks', (_label, options) => {
    expect(service(options).svc.status()).toEqual({ state: 'none' })
  })

  it('Start empty is recorded: never asked again, and a later Bring them from another window changes nothing', async () => {
    const { svc, local, imports } = service()
    expect(svc.status()).toEqual({ state: 'ask' })
    await expect(svc.answer('empty')).resolves.toEqual({ status: { state: 'answered', answer: 'empty' } })
    expect(svc.status()).toEqual({ state: 'answered', answer: 'empty' })
    await expect(svc.answer('bring')).resolves.toEqual({ status: { state: 'answered', answer: 'empty' } })
    expect(imports()).toBe(0)
    expect(JSON.parse(readFileSync(join(local.profileRoot, MOUSSE_IMPORT_RECORD), 'utf8'))).toMatchObject({ answer: 'empty', state: 'done' })
  })

  it('Bring them from two windows at once imports once; the record keeps counts and names, never a value', async () => {
    const { svc, local, imports } = service()
    const [first, second] = await Promise.all([svc.answer('bring'), svc.answer('bring')])
    expect(first.result?.settings).toBe(true)
    expect(second).toEqual({ status: { state: 'answered', answer: 'bring' } })
    expect(imports()).toBe(1)
    const record = readFileSync(join(local.profileRoot, MOUSSE_IMPORT_RECORD), 'utf8')
    expect(JSON.parse(record)).toMatchObject({ answer: 'bring', state: 'done', result: { projects: { brought: 1 } } })
    for (const value of ['#ff8800', 'claude-opus', '/opt/claude', 'sk-or-secret']) expect(record).not.toContain(value)
    expect(svc.status()).toEqual({ state: 'answered', answer: 'bring' })
  })

  it('an import that fails midway still counts as answered', async () => {
    const { svc, local } = service()
    local.settings.set = () => { throw new Error('disk full') }
    await expect(svc.answer('bring')).rejects.toThrow('disk full')
    expect(svc.status()).toEqual({ state: 'answered', answer: 'bring' })
  })

  it('the command line asks for it by name: it imports again after an answer', async () => {
    const { svc, imports } = service()
    await svc.answer('empty')
    const again = await svc.answer('bring', { again: true })
    expect(again.result?.settings).toBe(true)
    expect(imports()).toBe(1)
  })

  it('Mousse itself refuses an answer', async () => {
    await expect(service({ flavour: 'mousse' }).svc.answer('bring')).rejects.toMatchObject({ code: 'not_localstaging' })
  })
})

describe('the protocol methods', () => {
  function ctxFor(connection: unknown) {
    const normal = normalHome()
    const local = localstagingProfile()
    const { target } = targetFor(local.profileRoot, local.settings)
    const mousseImport = new MousseImportService({
      profileRoot: local.profileRoot,
      flavour: () => APP_FLAVOURS.localstaging,
      findSource: () => source(normal.home),
      target: () => target
    })
    const events: string[] = []
    const ctx = {
      mms: { mousseImport, settings: local.settings, projects: { listProjects: () => [] } },
      connection,
      emitEvent: (type: string) => events.push(type)
    } as unknown as HandlerContext
    return { ctx, events, local }
  }

  it('a window on this computer asks and answers; the windows hear of the new settings and projects', async () => {
    const { ctx, events, local } = ctxFor({ clientType: 'gui' })
    await expect(dispatchMethod(ctx, 'mousseImport.status', {})).resolves.toEqual({ state: 'ask' })
    const answered = await dispatchMethod(ctx, 'mousseImport.answer', { answer: 'bring' }) as { result?: { settings: boolean } }
    expect(answered.result?.settings).toBe(true)
    expect(events).toEqual(['settings.changed', 'projects.updated'])
    expect(local.settings.get().appearance.accentColor).toBe('#ff8800')
    await expect(dispatchMethod(ctx, 'mousseImport.status', {})).resolves.toEqual({ state: 'answered', answer: 'bring' })
  })

  it.each([
    ['another computer through Bridge', { clientType: 'gui', bridgeCaller: { node: 'nod_other' } }],
    ['a bridge connection', { clientType: 'bridge' }],
    ['a caller with no connection', undefined]
  ])('%s is refused, and nothing is recorded', async (_label, connection) => {
    const { ctx, local } = ctxFor(connection)
    await expect(dispatchMethod(ctx, 'mousseImport.status', {})).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dispatchMethod(ctx, 'mousseImport.answer', { answer: 'bring' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(readdirSync(local.profileRoot)).not.toContain(MOUSSE_IMPORT_RECORD)
  })

  it('an answer that is neither bring nor empty is refused', async () => {
    const { ctx } = ctxFor({ clientType: 'cli' })
    await expect(dispatchMethod(ctx, 'mousseImport.answer', { answer: 'everything' })).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('mousse-cli profile import-from-mousse', () => {
  it('imports even after an answer, and --empty answers Start empty; it prints what came', async () => {
    const { vi } = await import('vitest')
    vi.resetModules()
    const calls: Array<[string, unknown]> = []
    vi.doMock('../src/cli/mmsContext', () => ({
      openMms: async () => ({
        client: {
          request: async (method: string, params: unknown) => {
            calls.push([method, params])
            return (params as { answer: string }).answer === 'empty'
              ? { status: { state: 'answered', answer: 'empty' } }
              : { status: { state: 'answered', answer: 'bring' }, result: { settings: true, providers: { brought: ['claude'], notBrought: [] }, projects: { brought: 2, missing: 0 }, skills: { brought: ['humanize'], alreadyHere: [] }, wallpapers: 0, extensions: { brought: [], notBrought: [] }, keys: { brought: 0, state: 'not_brought' } } }
          }
        }
      }),
      closeMmsContext: async () => undefined
    }))
    const { runCliMain } = await import('../src/cli/runCliMain')
    const printed: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { printed.push(String(chunk)); return true })
    try {
      await runCliMain(['profile', 'import-from-mousse'])
      await runCliMain(['profile', 'import-from-mousse', '--empty'])
    } finally {
      write.mockRestore()
      vi.doUnmock('../src/cli/mmsContext')
    }
    expect(calls).toEqual([['mousseImport.answer', { answer: 'bring', again: true }], ['mousseImport.answer', { answer: 'empty' }]])
    expect(printed.join('')).toContain('Brought settings and look, 1 provider, 2 projects, 1 skill. Sign in or add keys where a provider asks.')
  })
})
