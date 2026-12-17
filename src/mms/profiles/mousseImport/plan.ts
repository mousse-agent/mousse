import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { APP_FLAVOURS } from '../../../shared/appFlavour'
import { isProfileId } from '../../../shared/profiles/ids'
import { getDefaultSettings, type MousseSettingsUpdate } from '../../../shared/settings'
import type { InstanceConfigPatch, ModelPrefs, RegistrySourcePatch, TelemetrySetting } from '../../../shared/harness/types'
import { isPlainInstanceId, piProviderIdOf } from '../../../shared/providerInstances'
import { isWallpaperId } from '../../../shared/themes/wallpaperImage'
import type { ExtensionInstallRequest } from '../../../shared/extensions/types'

/**
 * Mousse localstaging's first-launch import, read side: what the normal Mousse profile holds that localstaging may
 * take, found with plain file reads only. Nothing here writes, locks, renames or opens a database of the normal
 * profile; its files are read whole with `readFileSync` and listed with `readdirSync`.
 *
 * Only allow-listed things come across: the look (`settings.appearance`, keyboard shortcuts and the wallpaper images
 * its themes use), model choices and hidden models, the providers added with their non-secret settings, the
 * projects list (paths only), and the skills and extensions the owner installed. Never: bots, schedules, automations,
 * wake-ups, monitors, threads, pairings, Groups, Plus sign-in, the computer identity, net keys, sign-ins (OAuth) or
 * API keys (`auth.json` is not read here at all).
 */

/** The normal Mousse profile an import reads. */
export interface NormalMousseProfile {
  /** The normal app's home (`~/.mousse`). */
  home: string
  profileId: string
  profileRoot: string
}

/** One provider entry to add or update, with only its non-secret settings. */
export interface ImportedInstance {
  instanceId: string
  driver: string
  enabled: boolean
  /** Settings an add or a configure takes; `provider`, `setup` and `source` only apply when the entry is added. */
  config: InstanceConfigPatch
  modelPrefs?: ModelPrefs
}

export interface ImportedExtension {
  extensionId: string
  version: string
  request: ExtensionInstallRequest
}

export interface MousseImportPlan {
  from: NormalMousseProfile
  /** Allow-listed settings, for `SettingsStore.set`; selections still name the normal profile's instance ids. */
  settings: MousseSettingsUpdate
  instances: ImportedInstance[]
  /** Project folders, paths only. */
  projects: string[]
  /** Skill folders the owner installed (`integrations/skills/<name>`). */
  skills: Array<{ name: string; dir: string }>
  /** Wallpaper originals the imported themes use. */
  wallpapers: string[]
  extensions: ImportedExtension[]
}

export interface FindNormalProfileOptions {
  env?: NodeJS.ProcessEnv
  /** `$HOME`'s folder. */
  homedir?: string
  /** The account's home from the user database. */
  accountHomedir?: string
}

/** Where a test or a proof points the import (a throwaway normal home); unset in normal use. */
export const IMPORT_SOURCE_ENV = 'MOUSSE_IMPORT_FROM_HOME'

function accountHome(): string | undefined {
  try {
    return userInfo().homedir
  } catch {
    return undefined
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!!path && !path.startsWith('..') && !isAbsolute(path))
}

function isDirectory(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * The normal Mousse home and its default profile: `$HOME/.mousse`, else the account's own `~/.mousse` (the user
 * database home, which a changed `$HOME` does not move), or the folder MOUSSE_IMPORT_FROM_HOME names. Undefined when
 * none has a readable `installation.json` naming a default profile whose folder is inside that home.
 */
export function findNormalMousseProfile(options: FindNormalProfileOptions = {}): NormalMousseProfile | undefined {
  const env = options.env ?? process.env
  const named = env[IMPORT_SOURCE_ENV]
  const homes = named
    ? [resolve(named)]
    : [options.homedir ?? homedir(), options.accountHomedir ?? accountHome()]
        .filter((home): home is string => !!home)
        .map((home) => join(home, APP_FLAVOURS.mousse.homeDirName))
  for (const home of [...new Set(homes)]) {
    const found = normalProfileAt(home)
    if (found) return found
  }
  return undefined
}

/** The default profile of the Mousse home at `home`, read from its `installation.json`. */
export function normalProfileAt(home: string): NormalMousseProfile | undefined {
  const installation = readJson(join(home, 'installation.json'))
  if (!isRecord(installation)) return undefined
  const profileId = installation.defaultProfileId
  if (typeof profileId !== 'string' || !isProfileId(profileId)) return undefined
  const records = Array.isArray(installation.profiles) ? installation.profiles : []
  const record = records.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === profileId)
  const relativeRoot = typeof record?.rootRelativePath === 'string' ? record.rootRelativePath : join('profiles', profileId)
  const profileRoot = resolve(home, relativeRoot)
  if (!isInside(home, profileRoot) || profileRoot === resolve(home) || !isDirectory(profileRoot)) return undefined
  return { home: resolve(home), profileId, profileRoot }
}

const SELECTION_KEYS = ['llmProvider', 'model', 'effort', 'instanceId', 'name'] as const

function selectionOf(raw: unknown, keys: readonly string[] = SELECTION_KEYS): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const picked: Record<string, string> = {}
  for (const key of keys) if (typeof raw[key] === 'string') picked[key] = raw[key] as string
  return Object.keys(picked).length ? picked : undefined
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
}

function booleanMap(value: unknown): Record<string, boolean> | undefined {
  if (!isRecord(value)) return undefined
  const picked = Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
  return Object.keys(picked).length ? picked : undefined
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const picked = Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  return Object.keys(picked).length ? picked : undefined
}

/**
 * The allow-listed settings of a profile's `mousse.conf`: the look (every `settings.appearance` key this build knows),
 * keyboard shortcuts, which skills are on, the default, title and per-agent model choices. Everything else stays:
 * permissions and agent access, guardrails, runs, storage and branch names, error reports, MCP servers, the owner's
 * name for bots, the bot model, scheduled jobs.
 */
export function allowedSettings(conf: unknown): MousseSettingsUpdate {
  if (!isRecord(conf)) return {}
  const settings = isRecord(conf.settings) ? conf.settings : {}
  const update: MousseSettingsUpdate = {}

  if (isRecord(settings.appearance)) {
    const known = Object.keys(getDefaultSettings().appearance)
    const appearance = Object.fromEntries(known.filter((key) => settings.appearance && Object.hasOwn(settings.appearance as object, key)).map((key) => [key, (settings.appearance as Record<string, unknown>)[key]]))
    if (Object.keys(appearance).length) update.appearance = structuredClone(appearance) as unknown as MousseSettingsUpdate['appearance']
  }
  if (isRecord(settings.shortcuts)) {
    const shortcuts = Object.fromEntries(Object.entries(settings.shortcuts).filter((entry) => entry[1] === null || typeof entry[1] === 'string' || Array.isArray(entry[1])))
    if (Object.keys(shortcuts).length) update.shortcuts = structuredClone(shortcuts) as MousseSettingsUpdate['shortcuts']
  }
  const skills = isRecord(settings.integrations) && isRecord(settings.integrations.skills) ? settings.integrations.skills : undefined
  if (skills) {
    const picked: Record<string, unknown> = {}
    if (typeof skills.enabled === 'boolean') picked.enabled = skills.enabled
    const enabledSkills = stringList(skills.enabledSkills)
    if (enabledSkills) picked.enabledSkills = enabledSkills
    if (typeof skills.enableForMainAgent === 'boolean') picked.enableForMainAgent = skills.enableForMainAgent
    const forAgents = booleanMap(skills.enableForAgents)
    if (forAgents) picked.enableForAgents = forAgents
    if (Object.keys(picked).length) update.integrations = { skills: picked } as unknown as MousseSettingsUpdate['integrations']
  }

  const provider = selectionOf(conf.providers)
  if (provider?.llmProvider !== undefined && provider.model !== undefined) update.provider = provider as MousseSettingsUpdate['provider']
  const title = selectionOf(settings.title, [...SELECTION_KEYS, 'prompt', 'mode'])
  if (title) update.title = title as MousseSettingsUpdate['title']

  if (isRecord(conf.agents)) {
    const agents: Record<string, unknown> = {}
    const enabled = booleanMap(conf.agents.enabled)
    if (enabled) agents.enabled = enabled
    const llmProvider = stringMap(conf.agents.llmProvider)
    if (llmProvider) agents.llmProvider = llmProvider
    const model = stringMap(conf.agents.model)
    if (model) agents.model = model
    const headless = booleanMap(conf.agents.headless)
    if (headless) agents.headless = headless
    if (typeof conf.agents.defaultCli === 'string') agents.defaultCli = conf.agents.defaultCli
    // `permissionFlags` (skip-permission switches per agent CLI) is a safety choice and starts at its default.
    if (Object.keys(agents).length) update.agents = agents as MousseSettingsUpdate['agents']
  }
  return update
}

const TELEMETRY: readonly TelemetrySetting[] = ['agent_setting', 'off']

/** The non-secret settings of a stored provider entry an add or a configure takes. */
function instanceConfigOf(instanceId: string, raw: unknown): InstanceConfigPatch {
  const config = isRecord(raw) ? raw : {}
  const patch: InstanceConfigPatch = {}
  if (typeof config.displayName === 'string' && config.displayName.trim()) patch.displayName = config.displayName.trim()
  if (TELEMETRY.includes(config.telemetry as TelemetrySetting)) patch.telemetry = config.telemetry as TelemetrySetting
  if (typeof config.promptCacheHour === 'boolean') patch.promptCacheHour = config.promptCacheHour
  if (typeof config.binaryPath === 'string' && config.binaryPath.trim()) patch.binaryPath = config.binaryPath.trim()
  const args = stringList(config.args)
  if (args?.length) patch.args = args
  const env = stringMap(config.env)
  if (env) patch.env = env
  if (typeof config.loginMethod === 'string' && config.loginMethod) patch.loginMethod = config.loginMethod
  if (config.setup === 'managed' || config.setup === 'existing') patch.setup = config.setup
  if (isRecord(config.source) && config.source.kind === 'registry') patch.source = structuredClone(config.source) as unknown as RegistrySourcePatch
  const piProvider = piProviderIdOf(instanceId)
  if (piProvider) patch.provider = piProvider
  return patch
}

function modelPrefsOf(raw: unknown): ModelPrefs | undefined {
  if (!isRecord(raw)) return undefined
  const prefs: ModelPrefs = {
    hidden: stringList(raw.hidden) ?? [],
    order: stringList(raw.order) ?? [],
    favorites: stringList(raw.favorites) ?? [],
    custom: Array.isArray(raw.custom) ? (structuredClone(raw.custom.filter(isRecord)) as unknown as ModelPrefs['custom']) : []
  }
  return prefs.hidden.length || prefs.order.length || prefs.favorites.length || prefs.custom.length ? prefs : undefined
}

/**
 * The provider entries of a profile's `mousse.conf`: each one added, with its non-secret settings and its model
 * preferences (hidden, order, favorites, custom models). Left out: removed entries, entries that moved to another
 * agent, bot-only (locked) entries, and the per-app state an entry keeps (its sign-out in Mousse, the vendor file's
 * marker, a Codex model route agreed in its own config).
 */
export function importedInstances(conf: unknown): ImportedInstance[] {
  if (!isRecord(conf) || !isRecord(conf.providers) || !isRecord(conf.providers.instances)) return []
  const removed = new Set(stringList(conf.providers.removedInstances) ?? [])
  const prefs = isRecord(conf.providers.modelPrefs) ? conf.providers.modelPrefs : {}
  const instances: ImportedInstance[] = []
  for (const [instanceId, entry] of Object.entries(conf.providers.instances)) {
    if (!isPlainInstanceId(instanceId) || removed.has(instanceId) || !isRecord(entry) || typeof entry.driver !== 'string') continue
    const config = isRecord(entry.config) ? entry.config : {}
    if (config.profile === 'locked' || (typeof config.movedTo === 'string' && config.movedTo)) continue
    const modelPrefs = modelPrefsOf(prefs[instanceId])
    instances.push({
      instanceId,
      driver: entry.driver,
      enabled: entry.enabled !== false,
      config: instanceConfigOf(instanceId, config),
      ...(modelPrefs ? { modelPrefs } : {})
    })
  }
  return instances
}

/** Project folders from a profile's `projects.json`: absolute paths only, no linked checkouts, nothing inside `home`. */
export function importedProjects(raw: unknown, home: string): string[] {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.projects) ? raw.projects : []
  const paths: string[] = []
  for (const project of list) {
    if (!isRecord(project) || typeof project.path !== 'string' || !isAbsolute(project.path)) continue
    if (typeof project.checkoutOf === 'string' && project.checkoutOf) continue
    if (isInside(home, project.path) || paths.includes(project.path)) continue
    paths.push(project.path)
  }
  return paths
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** The skill folders the owner installed in a profile (`integrations/skills/<name>/SKILL.md`). */
export function importedSkills(profileRoot: string): Array<{ name: string; dir: string }> {
  const root = join(profileRoot, 'integrations', 'skills')
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  return names
    .filter((name) => SKILL_NAME.test(name) && isDirectory(join(root, name)) && isFile(join(root, name, 'SKILL.md')))
    .sort()
    .map((name) => ({ name, dir: join(root, name) }))
}

const WALLPAPER_ORIGINAL = /^([0-9a-f]{64})\.(?:png|jpg|webp)$/

/** The wallpaper originals the imported themes use, in the profile's `wallpapers/` folder. */
export function importedWallpapers(profileRoot: string, settings: MousseSettingsUpdate): string[] {
  const themes = Array.isArray(settings.appearance?.userThemes) ? settings.appearance.userThemes : []
  const used = new Set(themes.flatMap((theme) => {
    const id = isRecord(theme) && isRecord(theme.wallpaper) ? theme.wallpaper.id : undefined
    return typeof id === 'string' && isWallpaperId(id) ? [id] : []
  }))
  if (!used.size) return []
  const folder = join(profileRoot, 'wallpapers')
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return []
  }
  return names
    .filter((name) => {
      const match = WALLPAPER_ORIGINAL.exec(name)
      return !!match && used.has(match[1]) && isFile(join(folder, name))
    })
    .sort()
    .map((name) => join(folder, name))
}

/**
 * The extensions installed in a profile (`extensions/installed.json`), as install requests for this app: one from a
 * registry is installed again from that registry, the same version and the access the owner approved; one sideloaded
 * from a folder or archive is installed again from where it came from, when that is still there. Turned-off and broken
 * ones are left. Their settings, data and secrets are never read.
 */
export function importedExtensions(profileRoot: string): ImportedExtension[] {
  const installed = readJson(join(profileRoot, 'extensions', 'installed.json'))
  const records = isRecord(installed) && isRecord(installed.extensions) ? Object.values(installed.extensions) : []
  const extensions: ImportedExtension[] = []
  for (const record of records) {
    if (!isRecord(record) || record.status !== 'ready' || !isRecord(record.source) || !isRecord(record.approvedAuthority)) continue
    const extensionId = record.extensionId
    const version = record.version
    if (typeof extensionId !== 'string' || typeof version !== 'string') continue
    const approvedAuthority = structuredClone(record.approvedAuthority) as unknown as ExtensionInstallRequest['approvedAuthority']
    const source = record.source
    if (source.kind === 'registry' && typeof source.registryId === 'string') {
      extensions.push({ extensionId, version, request: { source: 'registry', registryId: source.registryId, extensionId, version, approvedAuthority } })
    } else if (source.kind === 'local' && typeof source.path === 'string' && isAbsolute(source.path) && !isInside(profileRoot, source.path)) {
      extensions.push({
        extensionId,
        version,
        request: { source: 'local', path: source.path, approvedAuthority, ...(source.developerOverride === true ? { developerOverride: true } : {}) }
      })
    }
  }
  return extensions.sort((a, b) => a.extensionId.localeCompare(b.extensionId))
}

/**
 * Everything an import would bring from `from`, read with plain file reads. The profile's `mousse.conf` holds the
 * settings; an older single-file home keeps them in the home's own `mousse.conf`, read when the profile has none.
 */
export function readMousseImportPlan(from: NormalMousseProfile): MousseImportPlan {
  const conf = readJson(join(from.profileRoot, 'mousse.conf')) ?? readJson(join(from.home, 'mousse.conf'))
  const settings = allowedSettings(conf)
  return {
    from,
    settings,
    instances: importedInstances(conf),
    projects: importedProjects(readJson(join(from.profileRoot, 'projects.json')), from.home),
    skills: importedSkills(from.profileRoot),
    wallpapers: importedWallpapers(from.profileRoot, settings),
    extensions: importedExtensions(from.profileRoot)
  }
}
