import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'fs'
import { basename, dirname, join } from 'path'
import { quarantineUnreadableFileSync } from '../data/AtomicFs'
import { trackFileWatcher } from '../diagnostics/liveCounts'
import { getDefaultSettings, type MousseSettings } from '../../shared/settings'
import type {
  MmsConfigSection,
  MousseAgentsConfig,
  MousseConf,
  MousseProvidersConfig,
  MousseSettingsSection,
  ScheduledConfigSection,
  ScheduledJobDefinition
} from './types'
import { MOUSSE_CONF_VERSION } from './types'
import { parseTellMe, type ScheduledJob } from '../../shared/types'
import { MOUSSE_CONF_PROFILE_KEYS } from '../../shared/profiles/settingsClassification'
import { pathsEqual } from '../profiles/pathSafety'
import {
  AGENT_JOB_LIMIT_RANGES,
  AGENT_JOB_LIMIT_SETTINGS,
  agentJobLimitOrDefault,
  agentJobLimitProblem,
  isAgentJobLimit,
  type AgentJobLimitKey,
  type AgentJobLimits
} from '../../shared/agentJobLimits'

function deepMerge<T extends Record<string, unknown>>(base: T, partial: Partial<T>): T {
  const result = { ...base }
  for (const key of Object.keys(partial) as Array<keyof T>) {
    const value = partial[key]
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
    if (value === undefined) continue
    const existing = base[key]
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMerge(
        existing as Record<string, unknown>,
        value as Record<string, unknown>
      ) as T[keyof T]
    } else {
      result[key] = value as T[keyof T]
    }
  }
  return result
}

/** The limits on agent jobs a file holds, only the ones that are whole numbers in range: a bad value reads as the default. */
function savedAgentJobLimits(raw: Partial<ScheduledConfigSection> | undefined): Partial<ScheduledConfigSection> {
  const saved: Partial<ScheduledConfigSection> = {}
  for (const key of Object.keys(AGENT_JOB_LIMIT_SETTINGS) as AgentJobLimitKey[]) {
    const setting = AGENT_JOB_LIMIT_SETTINGS[key]
    const value = raw?.[setting]
    if (isAgentJobLimit(key, value)) saved[setting] = value
  }
  return saved
}

function defaultMmsSection(): MmsConfigSection {
  return {
    autostart: false,
    logLevel: 'info'
  }
}

function splitSettings(full: MousseSettings): {
  settings: MousseSettingsSection
  providers: MousseProvidersConfig
  agents: MousseAgentsConfig
} {
  return {
    settings: {
      profile: full.profile,
      appearance: full.appearance,
      notifications: full.notifications,
      shortcuts: full.shortcuts,
      ...(full.pill ? { pill: full.pill } : {}),
      ...(full.speech ? { speech: full.speech } : {}),
      permissions: full.permissions,
      context: full.context,
      agentAccess: full.agentAccess,
      runs: full.runs,
      guardrails: full.guardrails,
      experimental: full.experimental,
      storage: full.storage,
      branches: full.branches,
      errorReports: full.errorReports,
      integrations: full.integrations,
      title: full.title,
      botModel: full.botModel
    },
    providers: { ...full.provider },
    agents: { ...full.agents }
  }
}

function mergeSettings(
  settings: MousseSettingsSection,
  providers: MousseProvidersConfig,
  agents: MousseAgentsConfig
): MousseSettings {
  return {
    ...settings,
    provider: { ...providers },
    agents: { ...agents }
  }
}

function jobToDefinition(job: ScheduledJob): ScheduledJobDefinition {
  return {
    id: job.id,
    name: job.name,
    prompt: job.prompt,
    schedule: job.schedule,
    enabled: job.enabled,
    threadId: job.threadId,
    projectId: job.projectId,
    createThread: job.createThread,
    selection: job.selection,
    ...(job.agent?.definitionId ? { agent: { definitionId: job.agent.definitionId } } : {}),
    // An automation's model by hand keeps its entry beside its name (#673); a build that writes only the name drops it.
    // One added for another device keeps that device (`ScheduledJobBot.device`): its runs are held to it.
    ...(job.bot ? { bot: { botId: job.bot.botId, scheduleId: job.bot.scheduleId, createdBy: job.bot.createdBy, ...(job.bot.ownerAsked !== undefined ? { ownerAsked: job.bot.ownerAsked } : {}), ...(job.bot.say !== undefined ? { say: job.bot.say } : {}), ...(job.bot.model ? { model: job.bot.model } : {}), ...(job.bot.model && job.bot.pick ? { pick: job.bot.pick } : {}), ...(job.bot.device ? { device: { ...job.bot.device } } : {}) } } : {}),
    // A job's `mode` is retired (Plan mode is gone): one saved with it runs as an agent's, and the field is dropped here.
    workspace: job.workspace,
    permissionMode: job.permissionMode,
    permissionCeiling: job.permissionCeiling,
    // Made by a bot in a turn held to another device: its runs stay held to that device (`ScheduledJobHeldTo`).
    ...(job.heldTo ? { heldTo: { ...job.heldTo } } : {}),
    createdBy: job.createdBy,
    accessCap: job.accessCap,
    expiresAt: job.expiresAt,
    // Only a chosen value is written: a job without one keeps reading as Worth a look.
    ...(parseTellMe(job.tellMe) ? { tellMe: parseTellMe(job.tellMe) } : {}),
    trigger: job.trigger,
    ...(job.keys?.length ? { keys: [...job.keys] } : {}),
    ...(job.draft ? { draft: job.draft } : {}),
    ...(job.cliName ? { cliName: job.cliName } : {}),
    repeat: job.repeat?.times
      ? { times: job.repeat.times, completed: job.repeat.completed }
      : undefined,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  }
}

function defaultConf(): MousseConf {
  const defaults = getDefaultSettings()
  const split = splitSettings(defaults)
  return {
    version: MOUSSE_CONF_VERSION,
    settings: split.settings,
    providers: split.providers,
    agents: split.agents,
    scheduled: { enabled: true, jobs: [] },
    mms: defaultMmsSection()
  }
}

const WINDOWS_REPLACE_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400]

function isRetryableWindowsFileError(err: unknown): boolean {
  if (process.platform !== 'win32' || !err || typeof err !== 'object') return false
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function retryWindowsFileOperation(operation: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      operation()
      return
    } catch (err) {
      if (!isRetryableWindowsFileError(err) || attempt >= WINDOWS_REPLACE_RETRY_DELAYS_MS.length) {
        throw err
      }
      sleepSync(WINDOWS_REPLACE_RETRY_DELAYS_MS[attempt]!)
    }
  }
}

function atomicWriteJson(path: string, data: unknown): void {
  const dir = dirname(path)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  // Atomic rename requires the temporary file to be on the same volume.
  const tmpPath = join(
    dir,
    `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  )
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8')
  try {
    try {
      // Antivirus, indexers, and editors can briefly deny replacement on Windows.
      retryWindowsFileOperation(() => renameSync(tmpPath, path))
    } catch (err) {
      if (!isRetryableWindowsFileError(err)) throw err
      // Last-resort Windows fallback: overwriting does not require delete sharing,
      // unlike rename. The fully-written temp file remains the source of truth.
      retryWindowsFileOperation(() => copyFileSync(tmpPath, path))
    }
  } finally {
    // Failed renames previously left an unbounded collection of config temp files.
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      /* best effort */
    }
  }
}

export class MousseConfigStore {
  private conf: MousseConf
  private watcher: FSWatcher | null = null
  private reloadListeners = new Set<() => void>()

  private constructor(
    private readonly confPath: string,
    conf: MousseConf,
    private readonly scope: 'installation' | 'profile',
    private readonly installation?: MousseConfigStore,
    private readonly writable = true
  ) {
    this.conf = conf
  }

  static loadInstallation(homeDir: string): MousseConfigStore {
    return MousseConfigStore.open(homeDir, 'installation')
  }

  static loadProfile(homeDir: string, installation?: MousseConfigStore): MousseConfigStore {
    if (installation && (installation.scope !== 'installation' || pathsEqual(homeDir, installation.getHomeDir()))) {
      throw new Error('A profile requires a distinct installation config root')
    }
    return MousseConfigStore.open(homeDir, 'profile', installation)
  }

  /** Local chrome holds a memory-only settings view. The daemon owns the configuration files. */
  static windowSettings(homeDir: string): MousseConfigStore {
    return new MousseConfigStore(join(homeDir, 'mousse.conf'), defaultConf(), 'profile', undefined, false)
  }

  private static open(homeDir: string, scope: 'installation' | 'profile', installation?: MousseConfigStore): MousseConfigStore {
    const path = join(homeDir, 'mousse.conf')
    if (existsSync(path)) {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<MousseConf>
        return new MousseConfigStore(path, MousseConfigStore.normalize(raw, scope), scope, installation)
      } catch (error) {
        if (!quarantineUnreadableFileSync(path, error)) throw error
      }
    }
    const store = new MousseConfigStore(path, defaultConf(), scope, installation)
    store.persist()
    return store
  }

  private static normalize(raw: Partial<MousseConf>, scope: 'installation' | 'profile'): MousseConf {
    const base = defaultConf()
    if (scope === 'installation') return { ...base, mms: { ...base.mms, ...raw.mms } }
    return {
      version: MOUSSE_CONF_VERSION,
      settings: deepMerge(
        base.settings as unknown as Record<string, unknown>,
        (raw.settings ?? {}) as Partial<Record<string, unknown>>
      ) as unknown as MousseSettingsSection,
      providers: { ...base.providers, ...(raw.providers ?? {}) },
      agents: deepMerge(
        base.agents as unknown as Record<string, unknown>,
        (raw.agents ?? {}) as Partial<Record<string, unknown>>
      ) as unknown as MousseAgentsConfig,
      scheduled: {
        enabled: raw.scheduled?.enabled ?? base.scheduled.enabled,
        jobs: raw.scheduled?.jobs ?? base.scheduled.jobs,
        ...(raw.scheduled?.webhooks ? { webhooks: raw.scheduled.webhooks } : {}),
        ...savedAgentJobLimits(raw.scheduled)
      },
      mms: base.mms
    }
  }

  getPath(): string {
    return this.confPath
  }

  getHomeDir(): string {
    return dirname(this.confPath)
  }

  getSnapshot(): MousseConf {
    const snapshot = structuredClone(this.conf)
    if (this.installation) snapshot.mms = this.installation.getMmsSection()
    return snapshot
  }

  getSettingsSection(): MousseSettingsSection {
    return structuredClone(this.conf.settings)
  }

  getProvidersSection(): MousseProvidersConfig {
    return structuredClone(this.conf.providers)
  }

  getAgentsSection(): MousseAgentsConfig {
    return structuredClone(this.conf.agents)
  }

  getScheduledSection(): ScheduledConfigSection {
    return structuredClone(this.conf.scheduled)
  }

  getMmsSection(): MmsConfigSection {
    return this.installation?.getMmsSection() ?? structuredClone(this.conf.mms)
  }

  /** Dotted-path read access (CLI `config get`); without a path returns the full snapshot. */
  get(): MousseConf
  get(path: string): unknown
  get(path?: string): unknown {
    const snapshot = this.getSnapshot()
    if (!path) return snapshot
    return getAtPath(snapshot as unknown as Record<string, unknown>, path.split('.').filter(Boolean))
  }

  persist(): void {
    this.write(this.conf)
  }

  private write(conf: MousseConf): void {
    // Mirrors must never write: their in-memory conf is loaded once and can go
    // stale relative to daemon-owned sections (e.g. scheduled). A whole-file write
    // from a stale mirror silently reverts those sections on disk.
    if (!this.writable) return
    const payload = { ...conf } as Record<string, unknown>
    if (this.scope === 'installation') {
      for (const key of MOUSSE_CONF_PROFILE_KEYS) delete payload[key]
    } else {
      delete payload.mms
    }
    atomicWriteJson(this.confPath, payload)
  }

  /**
   * Replaces one key under `settings.profile` whole (a merge could not remove a field of it): the file is written first,
   * and only then the live copy changes, so a failed write throws and leaves both as they were.
   */
  replaceProfileKey(key: string, value: unknown): void {
    this.assertPersonalMutation('settings')
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe config key path')
    const profile = { ...(this.conf.settings?.profile ?? {}), [key]: structuredClone(value) }
    const next: MousseConf = { ...this.conf, settings: { ...this.conf.settings, profile: profile as MousseSettingsSection['profile'] } }
    this.write(next)
    this.conf = next
  }

  /** Writes one key under `settings.runs` and keeps the others. */
  setRunsKey(key: string, value: unknown): void {
    this.assertPersonalMutation('settings')
    const runs = (this.conf.settings?.runs ?? {}) as unknown as Record<string, unknown>
    this.conf.settings = { ...this.conf.settings, runs: { ...runs, [key]: value } as unknown as MousseSettingsSection['runs'] }
    this.persist()
  }

  /** Dotted-path write access (CLI `config set`). Call save() to persist. */
  set(path: string, value: unknown): void {
    const segments = path.split('.').filter(Boolean)
    if (segments.some((segment) => ['__proto__', 'prototype', 'constructor'].includes(segment))) {
      throw new Error('Unsafe config key path')
    }
    if (segments.length === 0) {
      throw new Error('config set requires a key path')
    }
    const sections = ['settings', 'providers', 'agents', 'scheduled', 'mms']
    if (!sections.includes(segments[0])) {
      throw new Error(`Unknown config section '${segments[0]}'. Expected one of: ${sections.join(', ')}`)
    }
    if (segments[0] === 'mms' && this.installation) {
      this.installation.set(path, value)
      this.installation.save()
      return
    }
    this.assertPersonalMutation(segments[0])
    setAtPath(this.conf as unknown as Record<string, unknown>, segments, value)
  }

  private assertPersonalMutation(section: string): void {
    if (this.scope === 'installation' && (MOUSSE_CONF_PROFILE_KEYS as readonly string[]).includes(section)) {
      throw new Error('Personal settings require a bound profile')
    }
  }

  /** Flattened dotted-key listing (CLI `config list`), optionally filtered by prefix. */
  list(prefix?: string): Record<string, unknown> {
    const flat: Record<string, unknown> = {}
    flattenInto(flat, this.getSnapshot() as unknown as Record<string, unknown>, '')
    if (!prefix) return flat
    const filtered: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(flat)) {
      if (key === prefix || key.startsWith(`${prefix}.`)) filtered[key] = value
    }
    return filtered
  }

  save(): void {
    this.persist()
  }

  /** Assembles settings from the profile configuration sections. */
  assembleSettings(): MousseSettings {
    return mergeSettings(this.conf.settings, this.conf.providers, this.conf.agents)
  }

  updateSettingsSection(partial: Partial<MousseSettingsSection>): void {
    this.assertPersonalMutation('settings')
    this.conf.settings = deepMerge(
      this.conf.settings as unknown as Record<string, unknown>,
      partial as Partial<Record<string, unknown>>
    ) as unknown as MousseSettingsSection
    this.persist()
  }

  updateProvidersSection(partial: Partial<MousseProvidersConfig>): void {
    this.assertPersonalMutation('providers')
    const previous = this.conf.providers
    this.conf.providers = { ...this.conf.providers, ...partial }
    try {
      this.persist()
    } catch (error) {
      // Not saved, so not kept: a later save of another section must not write it after all.
      this.conf.providers = previous
      throw error
    }
  }

  updateAgentsSection(partial: Partial<MousseAgentsConfig>): void {
    this.assertPersonalMutation('agents')
    this.conf.agents = deepMerge(
      this.conf.agents as unknown as Record<string, unknown>,
      partial as Partial<Record<string, unknown>>
    ) as unknown as MousseAgentsConfig
    this.persist()
  }

  updateScheduledSection(partial: Partial<ScheduledConfigSection>): void {
    this.assertPersonalMutation('scheduled')
    if (partial.enabled !== undefined) {
      this.conf.scheduled.enabled = partial.enabled
    }
    if (partial.jobs !== undefined) {
      this.conf.scheduled.jobs = partial.jobs
    }
    if (partial.webhooks !== undefined) {
      this.conf.scheduled.webhooks = { ...partial.webhooks }
    }
    // Checked before anything is written, so a refused value leaves every setting as it was.
    for (const key of Object.keys(AGENT_JOB_LIMIT_SETTINGS) as AgentJobLimitKey[]) {
      const value = partial[AGENT_JOB_LIMIT_SETTINGS[key]]
      if (value !== undefined && !isAgentJobLimit(key, value)) throw new Error(agentJobLimitProblem(key))
    }
    for (const key of Object.keys(AGENT_JOB_LIMIT_SETTINGS) as AgentJobLimitKey[]) {
      const value = partial[AGENT_JOB_LIMIT_SETTINGS[key]]
      if (value !== undefined) this.conf.scheduled[AGENT_JOB_LIMIT_SETTINGS[key]] = value
    }
    this.persist()
  }

  /**
   * The minimum cadence for agent-made jobs. Reading it at each call applies settings changes without a restart.
   */
  agentJobLimits(): AgentJobLimits {
    const section = this.conf.scheduled
    return {
      minIntervalMinutes: agentJobLimitOrDefault('minIntervalMinutes', section.agentJobMinIntervalMinutes),
    }
  }

  updateMmsSection(partial: Partial<MmsConfigSection>): void {
    if (this.installation) {
      this.installation.updateMmsSection(partial)
      return
    }
    this.conf.mms = { ...this.conf.mms, ...partial }
    this.persist()
  }

  /** Apply a MousseSettingsUpdate-shaped patch across settings/providers/agents sections. */
  applySettingsPatch(partial: Partial<MousseSettings>): void {
    const pillShortcuts = partial.pill?.shortcuts
    if (partial.shortcuts || pillShortcuts) {
      // Replaced, not merged: a merge cannot remove a key, and resetting a shortcut removes its entry.
      this.assertPersonalMutation('settings')
      this.conf.settings = {
        ...this.conf.settings,
        ...(partial.shortcuts ? { shortcuts: structuredClone(partial.shortcuts) } : {}),
        ...(pillShortcuts ? { pill: { ...this.conf.settings.pill, shortcuts: structuredClone(pillShortcuts) } } : {})
      }
    }
    if (
      partial.profile ||
      partial.appearance ||
      partial.notifications ||
      partial.shortcuts ||
      partial.pill ||
      partial.speech ||
      partial.permissions ||
      partial.context ||
      partial.agentAccess ||
      partial.runs ||
      partial.guardrails ||
      partial.experimental ||
      partial.storage ||
      partial.branches ||
      partial.errorReports ||
      partial.integrations ||
      partial.title ||
      partial.botModel
    ) {
      this.updateSettingsSection({
        ...(partial.pill ? { pill: partial.pill } : {}),
        ...(partial.speech ? { speech: partial.speech as MousseSettingsSection['speech'] } : {}),
        ...(partial.context ? { context: partial.context as MousseSettingsSection['context'] } : {}),
        ...(partial.agentAccess ? { agentAccess: partial.agentAccess as MousseSettingsSection['agentAccess'] } : {}),
        ...(partial.runs ? { runs: partial.runs as MousseSettingsSection['runs'] } : {}),
        ...(partial.guardrails ? { guardrails: partial.guardrails as MousseSettingsSection['guardrails'] } : {}),
        ...(partial.experimental ? { experimental: partial.experimental as MousseSettingsSection['experimental'] } : {}),
        ...(partial.storage ? { storage: partial.storage as MousseSettingsSection['storage'] } : {}),
        ...(partial.branches ? { branches: partial.branches as MousseSettingsSection['branches'] } : {}),
        ...(partial.errorReports ? { errorReports: partial.errorReports as MousseSettingsSection['errorReports'] } : {}),
        ...(partial.profile ? { profile: partial.profile as MousseSettingsSection['profile'] } : {}),
        ...(partial.appearance
          ? { appearance: partial.appearance as MousseSettingsSection['appearance'] }
          : {}),
        ...(partial.notifications
          ? { notifications: partial.notifications as MousseSettingsSection['notifications'] }
          : {}),
        ...(partial.permissions
          ? { permissions: partial.permissions as MousseSettingsSection['permissions'] }
          : {}),
        ...(partial.integrations
          ? { integrations: partial.integrations as MousseSettingsSection['integrations'] }
          : {}),
        ...(partial.title ? { title: partial.title as MousseSettingsSection['title'] } : {}),
        ...(partial.botModel ? { botModel: partial.botModel as MousseSettingsSection['botModel'] } : {})
      })
    }
    if (partial.provider) {
      this.updateProvidersSection(partial.provider)
    }
    if (partial.agents) {
      this.updateAgentsSection(partial.agents as Partial<MousseAgentsConfig>)
    }
  }

  reloadFromDisk(): boolean {
    if (!existsSync(this.confPath)) return false
    try {
      const raw = JSON.parse(readFileSync(this.confPath, 'utf-8')) as Partial<MousseConf>
      this.conf = MousseConfigStore.normalize(raw, this.scope)
      for (const listener of this.reloadListeners) {
        listener()
      }
      return true
    } catch {
      return false
    }
  }

  startWatching(onReload?: () => void): void {
    if (onReload) {
      this.reloadListeners.add(onReload)
    }
    if (this.watcher) return
    const dir = join(this.confPath, '..')
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    this.watcher = trackFileWatcher(watch(this.confPath, () => {
      this.reloadFromDisk()
    }))
  }

  stopWatching(): void {
    this.watcher?.close()
    this.watcher = null
    this.reloadListeners.clear()
  }
}

function getAtPath(obj: Record<string, unknown>, segments: string[]): unknown {
  let current: unknown = obj
  for (const segment of segments) {
    if (!current || typeof current !== 'object') return undefined
    if (!Object.hasOwn(current, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function setAtPath(obj: Record<string, unknown>, segments: string[], value: unknown): void {
  let current = obj
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]
    const next = current[segment]
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      current[segment] = {}
    }
    current = current[segment] as Record<string, unknown>
  }
  current[segments[segments.length - 1]] = value
}

function flattenInto(target: Record<string, unknown>, obj: Record<string, unknown>, prefix: string): void {
  for (const [key, value] of Object.entries(obj)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenInto(target, value as Record<string, unknown>, path)
    } else {
      target[path] = value
    }
  }
}

export { jobToDefinition }
