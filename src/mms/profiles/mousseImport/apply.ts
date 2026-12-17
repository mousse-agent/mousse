import { copyFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ExtensionInstallRequest } from '../../../shared/extensions/types'
import type { AddInstanceInput, InstanceConfigPatch, ModelPrefsPatch } from '../../../shared/harness/types'
import type { MousseImportResult } from '../../../shared/mousseImport'
import type { MousseSettingsUpdate } from '../../../shared/settings'
import type { MousseImportPlan } from './plan'

/** Where an import writes: the localstaging profile's own services. Each call is the same one a window makes. */
export interface MousseImportTarget {
  profileRoot: string
  setSettings(update: MousseSettingsUpdate): void
  instances?: {
    /** The entries this profile has now, by id. */
    list(): Promise<Record<string, { driver: string; enabled: boolean }>>
    /** Adds an entry; resolves with the id it got. */
    add(input: AddInstanceInput): Promise<string>
    configure(instanceId: string, patch: InstanceConfigPatch): Promise<void>
    setEnabled(instanceId: string, enabled: boolean): Promise<void>
    setModelPrefs(instanceId: string, patch: ModelPrefsPatch): Promise<void>
  }
  /** Adds a project folder (`ProjectManager.openProject`); one already listed stays as it is. */
  openProject(path: string): void
  /** Stores a wallpaper image in this profile's store (`WallpaperStore.importFile`); its id is the same sha-256. */
  importWallpaper?(path: string): Promise<unknown>
  /** Ids of the extensions installed here already. */
  installedExtensions?(): Promise<string[]>
  installExtension?(request: ExtensionInstallRequest): Promise<void>
  /** Reads the normal app's API keys and saves them with this app's own vault (`keys.ts`); absent: keys stay. */
  importApiKeys?(from: MousseImportPlan['from']): Promise<MousseImportResult['keys']>
}

/** The longest one extension's install may take: a registry that does not answer leaves that extension out. */
export const EXTENSION_INSTALL_MS = 60_000

/** The most one skill folder may hold, so a stray folder never copies gigabytes. */
export const SKILL_MAX_BYTES = 64 * 1024 * 1024
const SKILL_MAX_FILES = 4000

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 197)}...` : text
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Fields only an add takes: an existing entry keeps its own. */
function configurePatch(config: InstanceConfigPatch): InstanceConfigPatch {
  const { provider: _provider, setup: _setup, source: _source, ...rest } = config
  return rest
}

/**
 * Copies a skill folder: regular files and folders only (links are left), into a temporary folder renamed into place,
 * so a failed copy leaves nothing half there. The source is only read.
 */
export function copySkillFolder(source: string, target: string): void {
  const temporary = join(target, '..', `.${basename(target)}.import-${process.pid}-${Date.now()}`)
  let bytes = 0
  let files = 0
  const copy = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(from)) {
      const path = join(from, name)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) copy(path, join(to, name))
      else if (info.isFile()) {
        bytes += info.size
        files += 1
        if (bytes > SKILL_MAX_BYTES || files > SKILL_MAX_FILES) throw new Error('the skill folder is too large to copy')
        copyFileSync(path, join(to, name))
      }
    }
  }
  try {
    copy(source, temporary)
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    throw error
  }
}

/** The selection with its instance id moved to the id the entry got here; undefined when that entry did not come. */
function remapSelection<T extends { instanceId?: string } | undefined>(selection: T, ids: ReadonlyMap<string, string>): T | undefined {
  if (!selection?.instanceId) return selection
  const id = ids.get(selection.instanceId)
  return id ? { ...selection, instanceId: id } : undefined
}

/**
 * Applies a plan through the profile's own services, in this order: provider entries (so the model choices can name
 * them), their API keys, settings, projects, skills, wallpapers, extensions. One item that fails is reported and the rest go on; only
 * the settings, which every other item leans on, fail the whole import.
 */
export async function applyMousseImport(plan: MousseImportPlan, target: MousseImportTarget): Promise<MousseImportResult> {
  const result: MousseImportResult = {
    settings: false,
    providers: { brought: [], notBrought: [] },
    projects: { brought: 0, missing: 0 },
    skills: { brought: [], alreadyHere: [] },
    wallpapers: 0,
    extensions: { brought: [], notBrought: [] },
    keys: { brought: 0, state: 'not_brought' }
  }

  // Provider entries: one already here (a built-in seed) takes the settings; a missing one is added.
  const ids = new Map<string, string>()
  if (target.instances) {
    const here = await target.instances.list().catch(() => ({} as Record<string, { driver: string; enabled: boolean }>))
    for (const instance of plan.instances) {
      try {
        let id = instance.instanceId
        const existing = here[id]
        if (existing && existing.driver === instance.driver) {
          const patch = configurePatch(instance.config)
          if (Object.keys(patch).length) await target.instances.configure(id, patch)
        } else {
          const slug = instance.instanceId.includes(':') ? instance.instanceId.slice(instance.instanceId.indexOf(':') + 1) : undefined
          id = await target.instances.add({ driver: instance.driver as AddInstanceInput['driver'], config: instance.config, ...(slug && !instance.config.provider ? { slug } : {}) })
        }
        if ((existing?.enabled ?? true) !== instance.enabled) await target.instances.setEnabled(id, instance.enabled)
        if (instance.modelPrefs) await target.instances.setModelPrefs(id, instance.modelPrefs)
        ids.set(instance.instanceId, id)
        result.providers.brought.push(id)
      } catch (error) {
        result.providers.notBrought.push({ instanceId: instance.instanceId, reason: message(error) })
      }
    }
  }

  // API keys, after the entries they belong to; sign-ins never come.
  if (target.importApiKeys) {
    try {
      result.keys = await target.importApiKeys(plan.from)
    } catch {
      result.keys = { brought: 0, state: 'skipped', reason: 'The keys could not be brought.' }
    }
  }

  // Settings: model choices follow their entries; one whose entry did not come is left at this app's default.
  const settings: MousseSettingsUpdate = { ...plan.settings }
  if (target.instances) {
    const provider = remapSelection(settings.provider as { instanceId?: string } | undefined, ids)
    if (provider) settings.provider = provider as MousseSettingsUpdate['provider']
    else delete settings.provider
    const title = remapSelection(settings.title as { instanceId?: string } | undefined, ids)
    if (title) settings.title = title as MousseSettingsUpdate['title']
    else delete settings.title
  } else {
    delete settings.provider
    delete settings.title
  }
  target.setSettings(settings)
  result.settings = true

  for (const path of plan.projects) {
    if (!isFolder(path)) {
      result.projects.missing += 1
      continue
    }
    try {
      target.openProject(path)
      result.projects.brought += 1
    } catch {
      result.projects.missing += 1
    }
  }

  const skillRoot = join(target.profileRoot, 'integrations', 'skills')
  for (const skill of plan.skills) {
    const destination = join(skillRoot, skill.name)
    try {
      lstatSync(destination)
      result.skills.alreadyHere.push(skill.name)
      continue
    } catch {
      // Not here yet.
    }
    try {
      mkdirSync(skillRoot, { recursive: true, mode: 0o700 })
      copySkillFolder(skill.dir, destination)
      result.skills.brought.push(skill.name)
    } catch {
      // A skill that cannot be copied is left; the others still come.
    }
  }

  if (target.importWallpaper) {
    for (const path of plan.wallpapers) {
      try {
        await target.importWallpaper(path)
        result.wallpapers += 1
      } catch {
        // A refused image is left; the theme shows without it.
      }
    }
  }

  if (target.installExtension) {
    const installed = new Set(await target.installedExtensions?.().catch(() => []) ?? [])
    for (const extension of plan.extensions) {
      if (installed.has(extension.extensionId)) continue
      try {
        await target.installExtension(extension.request)
        result.extensions.brought.push(extension.extensionId)
      } catch (error) {
        result.extensions.notBrought.push({ extensionId: extension.extensionId, reason: message(error) })
      }
    }
  }
  return result
}
