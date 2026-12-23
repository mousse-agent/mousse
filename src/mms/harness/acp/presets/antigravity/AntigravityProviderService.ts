import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { methods, type NewSessionResponse } from '@agentclientprotocol/sdk'
import type { CliProviderConfig, CliProviderConfigPatch, ConfiguredProvider, ProviderLoginOption, ProviderLoginResult } from '../../../../../shared/providerAuth'
import type { LlmModelOption, LlmProviderOption } from '../../../../../shared/settings'
import { ANTIGRAVITY_INSTANCE_ID } from '../../../../../shared/providerInstances'
import type { UserQuestionService } from '../../../../orchestrator/UserQuestionService'
import { atomicWriteJsonSync } from '../../../../data/AtomicFs'
import { AppError } from '../../../../../shared/errors'
import { harnessAppError } from '../../../../../shared/harness/types'
import { accountEmail } from '../../../../../shared/harness/status'
import { compareVersions, ImageRequestError, type GeneratedImage, type ImageModelFacts, type ImageRequestSpec, type LiveProcessHost, type OneShotSpec, type RuntimeUsage } from '../../../driver'
import { agyStandalonePaths, cliNames, findOnPath } from '../../../env'
import { isAuthRequired } from '../../auth'
import { initializeAgent } from '../../capabilities'
import { shareAntigravityTurns } from './shared'
import { closeAcpConnection, type AcpConnectionFactory } from '../../connection'
import { hasAvailableModelList, mergeModelOptions, modelOptions, thoughtConfigOption } from '../../models'
import { ANTIGRAVITY_APP_DATA_DIR, ANTIGRAVITY_AUTH_METHOD, ANTIGRAVITY_LABEL, ANTIGRAVITY_QUIRKS, antigravityConnectionFactory, antigravityGeminiHome, antigravityLoginLauncher, readAgyAcpFlags, forwardAntigravityCallback, privateSignInEnv, scrubbedAntigravityEnv, withoutAgySelfUpdate, terminalLoginAnswer, terminalLoginState, type AntigravityLaunchOptions, type AntigravityLoginLauncher, type AntigravityLoginRun, type AntigravityRuntimeChoice } from '../antigravity'
import { keepOption } from '../../permissions'
import { AcpSessions, type AcpChatInput, type AcpProcess, type OneShotInput, type SavedAcpSession } from '../../session'
import type { LoginSession } from '../../../../providers/LoginSession'
import { requireExecutable, sharedCliVersions, storedCliArgs, storedCliEnv, withUserEnv, type CliVersionCache, type StoredCliConfig } from '../../../cliConfig'
import { directLaunch } from '../../../resolveWindowsShim'
import { antigravityInstallState, cancelAntigravityInstall, manualAntigravityBinary, onAntigravityInstallEvent, runSharedAntigravityInstall, type AntigravityInstallProgress } from './installation'
import { activeNativeRuntime, declinedNativeVersion, installNativeAntigravity, keptNativeRuntime, readVendorFeed, restoreNativeAntigravity, type NativeRuntime, type NativeVerifier } from './nativeInstall'
import { NATIVE_FEED_BASE, NATIVE_MIN_VERSION, WITHDRAWN_NATIVE_VERSIONS, nativeReleaseRefusal, nativeTarget, parseVendorFeed, type NativeRelease, type NativeTarget } from './nativeRelease'
import { ANTIGRAVITY_IMAGE_MODELS, antigravityPictureAgent, antigravityPicturePrompt, AntigravityPictureTools, pictureFailure, pictureIn, subagentSessions } from './images'
import { ANTIGRAVITY_LEFTOVER_RULES, sessionLeftovers, settingsLeftover } from './oneShotGuards'
import { addLeftover, releasePlace, reservePlace, spawnInPlace, type Place, type PlaceProcess } from '../../../oneShot/places'
import type { OneShotTransport } from '../../../oneShot/route'
import { AgyUsageTurnError, agyUsageRefusal, parseAgyUsage, runAgy, type AgyRunner } from './usage'
import { ensureThreadWorkspace, threadWorkspaceFolder } from '../../../threadWorkspace'

/** How long a single shared `agy -p /usage` read may run under the service's own AbortController. */
const AGY_USAGE_DEADLINE_MS = 20_000

/** How often a picture's run looks for its picture (`generateImage`). */
const PICTURE_LOOK_MS = 250

/** Google's update feed is read at most this often. */
const FEED_TTL_MS = 6 * 60 * 60_000
/** Status reads reuse this computer's agy lookup for this long. */
const USER_AGY_TTL_MS = 15_000

/**
 * Under test, nothing outside the test is reached: no `agy` of this computer and no feed. A test
 * runner started through vitest's Node API leaves `NODE_ENV` unset, so its worker flag counts too.
 */
const underTest = (): boolean => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)

export const ANTIGRAVITY_PROVIDER_ID = 'antigravity'

/** Why nothing of an ended run is used, whatever it answered: its process may still run, or it wrote in its empty folder. */
function unsealed(run: { reaped: boolean; written?: string }): Error | undefined {
  if (!run.reaped) return harnessAppError({ code: 'protocol', message: 'The Antigravity process did not end after its request.' })
  if (run.written)
    return harnessAppError({ code: 'one_shot_tool_refused', reason: 'tool_detected', message: `Antigravity left ${run.written} in the empty folder of a request that runs no tools, so Mousse did not use its answer.` })
  return undefined
}

const isToolRefusal = (failure: unknown): boolean => failure instanceof AppError && failure.code === 'one_shot_tool_refused'

/** A single request running now, in its place; `picture`: it makes one. */
interface OneShotPlace { place: Place; proc?: PlaceProcess; picture?: true; launching(executable: string): void }

type ProfileSettings = {
  models?: LlmModelOption[]
  /** ISO time `models` was last listed by the agent. */
  modelsRefreshedAt?: string
  nativeSignedIn?: boolean
  sessions?: Record<string, SavedAcpSession>
  /** The `agy` whose limits reply reported a turn: its limits are not read again. */
  usageStopped?: { binary: string; version: string }
  /** An entry with a home of its own completed a sign-in in that home, which is still there (`AntigravityEntry`). */
  homeSignIn?: boolean
}
/**
 * Said when a home of its own, never signed in, opens a session anyway: this `agy` read a sign-in kept outside the
 * home (the computer's keyring), so the entry would run as another entry's account.
 */
/** The file in `agy`'s app data that holds a home's Google sign-in when it is kept in a file. */
export const ANTIGRAVITY_TOKEN_FILE = 'antigravity-oauth-token'

export const SHARED_SIGN_IN_MESSAGE = 'This agy keeps one Google sign-in for the whole computer, so this entry cannot have an account of its own. Update agy, then sign in again.'
/** The folders of a home that link to the user's own `~/.gemini` skills: unlinked, never followed, when the home is deleted. */
const SKILL_LINKS = [['config', 'skills'], ['antigravity-cli', 'skills']]

/**
 * An Antigravity entry added after the first: its settings and saved sessions in its state folder, and the agent's
 * folders (its Google sign-in included) in a home of its own, which nothing else reads.
 */
export interface AntigravityEntry {
  instanceId: string
  /** `<profileHome>/harness/<id>`: settings.json, workspaces and the browser helper. */
  stateDir: string
  /** `<stateDir>/home`: `gemini-home` and `bot-gemini-home`. */
  home: string
}
const NOT_INSTALLED_MESSAGE = 'Install Antigravity first, then sign in'
/**
 * What a failed `agy acp --login` says, in Mousse's words: agy's own line may hold the code it was given (decoded, or as
 * the address it came in), so none of it leaves this computer. The reasons Mousse knows are named.
 */
export function terminalLoginFailure(reason: string): string {
  if (/invalid_grant|malformed auth code|invalid authorization code|authorization code/i.test(reason)) return 'Google did not accept that code. Start the sign-in again and paste the new code.'
  if (/invalid state|state parameter/i.test(reason)) return 'That address belongs to another sign-in. Start the sign-in again.'
  if (/cancel|denied/i.test(reason)) return 'Google sign-in was cancelled or access was denied. Try again.'
  return 'Antigravity could not finish the sign-in. Try again.'
}

/** How long `agy acp --login` waits for its code before Mousse ends it. */
const ANTIGRAVITY_TERMINAL_LOGIN_TIMEOUT_MS = 10 * 60_000
const SIGN_IN_REQUIRED_MESSAGE = 'Sign in to Antigravity in Settings before chatting'

export interface AntigravityServiceOptions {
  /** An entry added after the first, with a home of its own; absent for the first entry (the profile's). */
  entry?: AntigravityEntry
  /**
   * Test seam: opens agent connections on the agent folders under `geminiRoot` (the ACP process boundary). Used for
   * the check of an entry's sign-in in a scratch home (`signInOutsideHome`), and for everything when `connect` is unset.
   */
  connectIn?: (geminiRoot: string) => AcpConnectionFactory
  /** Test seam: opens agent connections instead of starting the agent (the ACP process boundary). */
  connect?: AcpConnectionFactory
  /** Test seam: starts `agy acp --login` on the agent folders under `geminiRoot` (the process boundary of that sign-in). */
  loginIn?: (geminiRoot: string) => AntigravityLoginLauncher
  /**
   * The manual agent path, extra args and variables: the instance config's (the gateway's).
   * Without it the verified install runs with none.
   */
  launch?: () => StoredCliConfig
  telemetryArgs?: () => readonly string[] | undefined
  /** Saves launch settings through the gateway's `configure` (an install drops a manual path). */
  saveLaunch?: (patch: CliProviderConfigPatch) => Promise<void>
  /**
   * Finds the user's own `agy` (PATH, then Google's install folder). The driver hands in the
   * gateway's lookup; tests pass their own, and without either none is found under test.
   */
  findUserAgy?: () => string | undefined
  /** Test seam: use the gateway's lookup (`useAgyFinder`) under test too, as it is used in production. */
  gatewayLookupUnderTest?: boolean
  /** Test seam: runs `agy -p /usage` (the process boundary of the limits read). */
  runAgy?: AgyRunner
  /** Test seams for Mousse's own `agy`: the target, the network, the start-up check and the clock. */
  native?: {
    target?: NativeTarget
    fetch?: typeof fetch
    verify?: NativeVerifier
    withdrawn?: readonly string[]
    now?: () => number
  }
}

/**
 * The profile's Antigravity: its settings, the agent that runs and its Google sign-in. Turns run
 * on the ACP core (`harness/acp`) with the Antigravity preset.
 */
/** The folder of the profile's own Antigravity service: its settings, and its folders for threads with no project. */
export function antigravityProviderDir(profileHome: string): string {
  return join(profileHome, 'providers', 'antigravity')
}

/** One `[sessionId, threadId]` per line: the sessions a thread had before its latest, which is all the settings keep. */
const SESSION_THREADS_FILE = 'session-threads.jsonl'

/**
 * The Mousse thread of each of these Antigravity session ids, where one had it: read from the files of every entry of
 * the profile (the first one's folder, and each added entry's `harness/antigravity_<slug>`).
 */
export function antigravityThreadsForSessions(profileHome: string, sessionIds: readonly string[]): Map<string, string> {
  const found = new Map<string, string>()
  if (!sessionIds.length) return found
  const wanted = new Set(sessionIds)
  const note = (sessionId: unknown, threadId: unknown): void => {
    if (typeof sessionId === 'string' && typeof threadId === 'string' && wanted.has(sessionId)) found.set(sessionId, threadId)
  }
  const dirs = [antigravityProviderDir(profileHome)]
  try {
    for (const name of readdirSync(join(profileHome, 'harness'))) if (name.startsWith('antigravity_')) dirs.push(join(profileHome, 'harness', name))
  } catch {
    // No added entries.
  }
  for (const dir of dirs) {
    try {
      for (const line of readFileSync(join(dir, SESSION_THREADS_FILE), 'utf8').split('\n')) {
        try {
          const [sessionId, threadId] = JSON.parse(line) as unknown[]
          note(sessionId, threadId)
        } catch {
          // An empty or half-written line.
        }
      }
    } catch {
      // No past sessions recorded.
    }
    try {
      const { sessions } = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as ProfileSettings
      for (const [threadId, saved] of Object.entries(sessions ?? {})) note(saved?.sessionId, threadId)
    } catch {
      // No settings yet, or unreadable ones: the entry itself says so.
    }
  }
  return found
}

export class AntigravityProviderService {
  private readonly settingsPath: string
  private readonly profileDir: string
  /** Where `gemini-home` and `bot-gemini-home` are: the entry's own home, else `profileDir`. */
  private readonly geminiRoot: string
  private readonly instanceId: string
  /** Why this entry's home cannot keep a sign-in of its own (`SHARED_SIGN_IN_MESSAGE`), once seen. */
  private isolationError?: string
  private settings: ProfileSettings
  /** Set when settings.json exists but cannot be read; blocks every write until the next start. */
  private settingsError?: string
  private stopped = false
  private readonly loginSessions = new Set<LoginSession>()
  /** Bumped when the launch settings change. */
  private launchGeneration = 0
  /** Aborts this service's own install when it stops. The installation allows one install at a time. */
  private installing?: AbortController
  private readonly unsubscribeInstall: () => void
  /** Bumped when a sign-in succeeds, so an older process's late sign-in request is ignored. */
  private signInGeneration = 0
  private readonly acp: AcpSessions
  /** Google's update feed as last read, and when: the release it names, undefined when unreadable. */
  private feed?: { value: NativeRelease | undefined; at: number }
  private feedReading?: Promise<NativeRelease | undefined>
  /** The user's own `agy` as last looked up, and when. */
  private userAgyFound?: { path: string | undefined; at: number }
  /** The user's `agy` kept while its own update replaces the file (`holdExecutable`). */
  private heldAgy?: { path: string | undefined }
  /** Resolved versions of the user's `agy`, by executable fingerprint: one too old is passed over. */
  private readonly userAgyVersions = new Map<string, string>()
  /** Fingerprints with an in-flight background version lookup (failed ones are cleared so `CliVersionCache` retries). */
  private readonly userAgyChecks = new Set<string>()
  /** The gateway's lookup of the user's `agy` (its login-shell PATH too), set by the driver. */
  private agyFinder?: () => string | undefined
  /** A running check of whether `agy` is already signed in. */
  private signInCheck?: Promise<boolean>
  /** A running limits read: callers share it under a service-owned deadline so one caller's abort never kills it. */
  private usageReading?: Promise<RuntimeUsage>
  private usageController?: AbortController
  /** Clients are told through these hooks, set by the profile services. */
  readonly hooks: { changed?: () => void; installProgress?: (message: string) => void } = {}

  constructor(private readonly profileHome: string, private readonly installationHome: string, questions: UserQuestionService,
    private readonly versions: CliVersionCache = sharedCliVersions, private readonly options: AntigravityServiceOptions = {}) {
    this.profileDir = options.entry?.stateDir ?? antigravityProviderDir(profileHome)
    this.geminiRoot = options.entry?.home ?? this.profileDir
    this.instanceId = options.entry?.instanceId ?? ANTIGRAVITY_INSTANCE_ID
    this.settingsPath = join(this.profileDir, 'settings.json')
    this.settings = {}
    // Only a missing file counts as new settings: an unreadable one is never overwritten.
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      this.settings = parsed as ProfileSettings
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT')
        this.settingsError = `Mousse could not read this profile's Antigravity settings (${this.settingsPath}). Fix or remove the file, then restart Mousse.`
    }
    this.acp = new AcpSessions({
      label: ANTIGRAVITY_LABEL,
      usageLimitProvider: ANTIGRAVITY_PROVIDER_ID,
      defaultInstanceId: this.instanceId,
      questions,
      quirks: ANTIGRAVITY_QUIRKS,
      // Antigravity's own option labels; it asks for every tool.
      classifyOption: keepOption,
      // Advertise ACP form elicitation so `agy` routes `ask_question` through Mousse's question widget instead of dumping markdown choices in chat.
      formElicitation: true,
      clientCapabilities: () => ({ elicitation: { form: {} } }),
      connect: options.connect ?? shareAntigravityTurns(this.connectionsIn(options.entry?.home), () => {
        const runtime = this.runtime()
        const settings = this.launchSettings()
        if (!runtime || !this.signedIn() || storedCliArgs(settings).length || Object.keys(storedCliEnv(settings)).length) return undefined
        return JSON.stringify([runtime.binary, this.launchGeneration, this.signInGeneration, this.options.telemetryArgs?.()])
      }),
      store: {
        saved: (threadId) => this.settings.sessions?.[threadId],
        setSaved: (threadId, saved) => {
          const prior = this.settings.sessions?.[threadId]?.sessionId
          if (prior !== saved?.sessionId) this.rememberSessions([[prior, threadId], [saved?.sessionId, threadId]])
          if (saved) this.settings.sessions = { ...this.settings.sessions, [threadId]: saved }
          else if (this.settings.sessions) {
            const { [threadId]: _dropped, ...rest } = this.settings.sessions
            this.settings.sessions = rest
          }
          this.save()
        },
        models: () => this.settings.models ?? [],
        setModels: (models) => {
          const changed = JSON.stringify(this.settings.models ?? []) !== JSON.stringify(models)
          this.settings.models = models
          this.settings.modelsRefreshedAt = new Date().toISOString()
          this.save()
          if (changed) this.notifyChanged()
        }
      },
      launchGeneration: () => this.launchGeneration,
      signInGeneration: () => this.signInGeneration,
      // The bot's restricted launch can fail independently of the entry's regular sign-in.
      markSignedOut: (process) => { if (!process.bot) this.markSignedOut() },
      signInRequiredMessage: SIGN_IN_REQUIRED_MESSAGE
    })
    // An install is shared by every profile of the installation; each tells its own clients.
    this.unsubscribeInstall = onAntigravityInstallEvent(installationHome, (event) => {
      if (this.stopped) return
      if (event.type === 'progress') {
        try { this.hooks.installProgress?.(event.message) } catch { /* progress is best effort */ }
      } else if (event.type === 'finished' && this.installing) {
        // This service's own install reports once its settings have changed (see `install`).
      } else this.notifyChanged()
    })
  }

  /** Agent processes on the folders under `privateHome` (an entry's own home, or a scratch home); the profile's without it. */
  private connectionsIn(privateHome: string | undefined): AcpConnectionFactory {
    if (privateHome && this.options.connectIn) return this.options.connectIn(privateHome)
    if (!privateHome && this.options.connectIn) return this.options.connectIn(this.profileDir)
    return antigravityConnectionFactory(this.launchOptions(privateHome))
  }

  /** `agy acp --login` on this entry's folders (its own home, else the profile's), as its agent processes run. */
  private loginLauncher(): AntigravityLoginLauncher {
    const privateHome = this.options.entry?.home
    if (this.options.loginIn) return this.options.loginIn(privateHome ?? this.profileDir)
    return antigravityLoginLauncher(this.launchOptions(privateHome))
  }

  private launchOptions(privateHome: string | undefined): AntigravityLaunchOptions {
    return {
      profileDir: this.profileDir,
      profileHome: this.profileHome,
      ...(privateHome ? { privateHome } : {}),
      runtime: () => this.runtime(),
      args: () => storedCliArgs(this.launchSettings()),
      telemetryArgs: this.options.telemetryArgs,
      env: (base) => withUserEnv(base, storedCliEnv(this.launchSettings())),
      spawnOneShot: (cwd, launch) => this.spawnOneShot(cwd, launch),
      makesPicture: (cwd) => this.oneShotPlaces.get(cwd)?.picture === true
    }
  }

  /** The places of the single requests running now, by their `work` folder (`oneShotTransport`). */
  private readonly oneShotPlaces = new Map<string, OneShotPlace>()

  /** Starts a single request's agent in its place: its tree is recorded before it runs (`spawnInPlace`). */
  private spawnOneShot(cwd: string, launch: { command: string; args: string[]; env: NodeJS.ProcessEnv }) {
    const held = this.oneShotPlaces.get(cwd)
    if (!held) throw new Error('An Antigravity single request runs only in a place of its own.')
    // The program as it resolves now must be the one admitted (`OneShotEvents.launching`), or nothing starts.
    held.launching(launch.command)
    const proc = spawnInPlace(held.place, { ...launch, purpose: 'antigravity-one_shot', instanceId: this.instanceId, cwd })
    held.proc = proc
    return proc.child
  }

  private save(): void {
    if (this.settingsError) return
    mkdirSync(this.profileDir, { recursive: true })
    atomicWriteJsonSync(this.settingsPath, this.settings)
  }

  /** Keeps which thread each session was, for Usage History. A name only: a failed write never fails the turn. */
  private rememberSessions(pairs: Array<[sessionId: string | undefined, threadId: string]>): void {
    const lines = pairs.filter(([sessionId]) => sessionId).map((pair) => `${JSON.stringify(pair)}\n`).join('')
    if (!lines || this.settingsError) return
    try {
      mkdirSync(this.profileDir, { recursive: true })
      appendFileSync(join(this.profileDir, SESSION_THREADS_FILE), lines)
    } catch {
      // The session then shows without its thread's name.
    }
  }

  /** The stored agent path, args and variables: the instance config's, never `settings.json`. */
  private launchSettings(): StoredCliConfig {
    return this.options.launch?.() ?? {}
  }


  /** Uses the configured executable, the user's agy, or the managed install, in that order. */
  private runtime(): AntigravityRuntimeChoice | undefined {
    const manual = this.launchSettings().binaryPath
    if (manual) {
      try { return { binary: manualAntigravityBinary(manual), source: 'manual' } } catch { return undefined }
    }
    const own = this.userAgy()
    if (own) return { binary: own, source: 'user' }
    const managed = this.nativeRuntime()
    return managed ? { binary: managed.binary, source: 'managed' } : undefined
  }

  private binary(): string | undefined { return this.runtime()?.binary }

  /**
   * The user's own `agy`, unless its version is known to be older than `NATIVE_MIN_VERSION`. Looked
   * up at most every `USER_AGY_TTL_MS`; its version is read once per executable, in the background.
   */
  private userAgy(): string | undefined {
    if (this.heldAgy) return this.heldAgy.path
    const now = Date.now()
    if (!this.userAgyFound || now - this.userAgyFound.at > USER_AGY_TTL_MS) {
      // Under test only a lookup the test hands in runs: never this computer's own agy.
      const lookup = underTest() && !this.options.gatewayLookupUnderTest ? undefined
        : this.agyFinder ?? (() => findOnPath(cliNames('agy'), { env: process.env, searchPath: agyStandalonePaths() }))
      const find = this.options.findUserAgy ?? lookup ?? (() => undefined)
      let path: string | undefined
      try { path = find() } catch { path = undefined }
      const before = this.userAgyFound?.path
      this.userAgyFound = { path, at: now }
      if (before !== undefined && before !== path) this.runtimeChanged()
    }
    const path = this.userAgyFound.path
    if (!path) return undefined
    let key = path
    try {
      const info = statSync(path)
      key = `${path}|${info.size}|${info.mtimeMs}`
    } catch { /* looked up again on the next read */ }
    if (!this.userAgyVersions.has(key) && !this.userAgyChecks.has(key)) {
      this.userAgyChecks.add(key)
      void this.versions.version(directLaunch(path), process.env).then((version) => {
        if (!version) return
        this.userAgyVersions.set(key, version)
        if (compareVersions(version, NATIVE_MIN_VERSION) < 0) this.runtimeChanged()
      }, () => undefined).finally(() => {
        this.userAgyChecks.delete(key)
      })
    }
    const version = this.userAgyVersions.get(key)
    return version && compareVersions(version, NATIVE_MIN_VERSION) < 0 ? undefined : path
  }

  /**
   * `agy update` is replacing the user's `agy` (`held`), or has ended. In between the file is missing
   * for a moment: the `agy` found before keeps running, instead of an older install of Mousse's (and
   * its sign-in) or Mousse's own download. Afterwards it is looked up again, and idle processes
   * restart on the new one.
   */
  holdExecutable(held: boolean): void {
    if (held) {
      this.heldAgy ??= { path: this.userAgy() }
      return
    }
    if (!this.heldAgy) return
    this.heldAgy = undefined
    this.userAgyFound = undefined
    this.runtimeChanged()
  }

  /** Looks the user's `agy` up the way the gateway does, so both name the same executable. */
  useAgyFinder(find: () => string | undefined): void {
    this.agyFinder = find
    this.userAgyFound = undefined
  }

  /** The agent to run changed on its own (an `agy` appeared or went): idle processes restart on it. */
  private runtimeChanged(): void {
    if (this.stopped) return
    this.relaunchAfterSettingsChange()
    this.notifyChanged()
  }

  /** This computer's target, found once (Linux checks for musl on disk). */
  private target?: { value: NativeTarget | undefined }
  private nativeTarget(): NativeTarget | undefined {
    this.target ??= { value: this.options.native?.target ?? nativeTarget() }
    return this.target.value
  }

  /**
   * Withdrawn releases: Mousse's own list, and the installed one when Google's feed went back to an
   * older version (the last good one then runs, and the feed's release installs on the next update).
   */
  private withdrawn(): readonly string[] {
    const base = this.options.native?.withdrawn ?? WITHDRAWN_NATIVE_VERSIONS
    const feed = this.feed?.value
    if (!feed) return base
    const installed = activeNativeRuntime(this.installationHome, this.nativeTarget(), base)
    return installed && compareVersions(feed.version, installed.version) < 0 ? [...base, installed.version] : base
  }

  /** Mousse's own verified `agy`. */
  private nativeRuntime(): NativeRuntime | undefined {
    return activeNativeRuntime(this.installationHome, this.nativeTarget(), this.withdrawn())
  }

  configured(): boolean { return Boolean(this.signedIn() && this.binary()) }
  configuredProvider(): ConfiguredProvider | undefined {
    return this.configured() ? { id: ANTIGRAVITY_PROVIDER_ID, label: 'Google Antigravity', authType: 'oauth', source: 'Google ACP agent' } : undefined
  }
  loginOption(): ProviderLoginOption {
    return { id: ANTIGRAVITY_PROVIDER_ID, label: 'Google Antigravity', authType: 'oauth', configured: this.configured(), description: 'Google ACP agent · personal sign-in' }
  }
  llmProvider(): LlmProviderOption | undefined {
    return this.configured() && this.settings.models?.length
      ? { id: ANTIGRAVITY_PROVIDER_ID, label: 'Google Antigravity', models: this.settings.models }
      : undefined
  }

  async login(session: LoginSession, cwd: string): Promise<ProviderLoginResult> {
    this.loginSessions.add(session)
    try {
      if (this.stopped) throw new Error('Antigravity provider is stopped')
      // A sign-in recorded in settings that cannot be saved would be lost at the next start.
      if (this.settingsError) throw new Error(this.settingsError)
      session.abort.signal.throwIfAborted()
      return await this.runLogin(session, cwd)
    } catch (error) {
      return { success: false, sessionId: session.sessionId, error: error instanceof Error ? error.message : String(error) }
    } finally {
      // The session is not aborted here: the gateway reads an aborted session as a cancelled sign-in.
      this.loginSessions.delete(session)
    }
  }

  /**
   * Sign-in is separate from install: with no agent there is nothing to sign in to. `agy` shares the
   * Google sign-in of this computer's `agy`: when it already has one, opening a session succeeds and
   * no Google flow starts. Otherwise Google's sign-in runs.
   */
  private async runLogin(session: LoginSession, cwd: string): Promise<ProviderLoginResult> {
    if (!this.binary()) throw new Error(NOT_INSTALLED_MESSAGE)
    session.abort.signal.throwIfAborted()
    session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: 'Starting Antigravity…' })
    // Ends with this sign-in however it ends (cancelled, failed or signed in): withdraws the paste field.
    const ended = new AbortController()
    const live = AbortSignal.any([session.abort.signal, ended.signal])
    let authUrl: string | undefined
    let linkShown!: () => void
    const firstLink = new Promise<void>((resolve) => { linkShown = resolve })
    const process = this.acp.launch('sign_in', (url) => {
      // The same link printed twice (stdout and the browser helper) is shown once.
      if (url === authUrl || live.aborted) return
      authUrl = url
      session.emitEvent({ sessionId: session.sessionId, type: 'auth_url', url, usesCallbackServer: true,
        instructions: 'Sign in through Google. If the browser is on another machine, paste its final redirect URL here.' })
      linkShown()
    })
    live.addEventListener('abort', () => { linkShown(); this.acp.close(process) }, { once: true })
    try {
      // The pasted-redirect fallback is offered only under Google's link, never before it: a redirect
      // is checked against the latest link's own loopback callback and state.
      void (async () => {
        await firstLink
        while (!live.aborted) {
          const callback = await session.waitForCallbackUrl(live)
          try {
            await forwardAntigravityCallback(authUrl!, callback)
            return
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (!live.aborted) session.emitEvent({ sessionId: session.sessionId, type: 'auth_url', url: authUrl!, usesCallbackServer: true, instructions: message })
          }
        }
      })().catch(() => undefined)
      await this.acp.initialize(process)
      let active = process
      let newSession = await this.openSignedIn(process, cwd)
      if (newSession && await this.sharesSignIn(cwd)) {
        this.isolationError = SHARED_SIGN_IN_MESSAGE
        throw new Error(SHARED_SIGN_IN_MESSAGE)
      }
      // `agy`'s ACP sign-in (`authenticate`) is not used when its terminal sign-in exists. From another computer it opens
      // a browser here, on a link that returns to this computer and that Mousse never sees (seen on agy 1.5.20:
      // `xdg-open` with a `localhost` callback). On this computer agy 1.6.0 opens a blank page instead
      // (`127.0.0.1/onboarding?login=true&acpOnboarding=1`, whose socket never connects). Its terminal sign-in shows a
      // link whose page hands out a code, which the person pastes into Mousse; the agent is then checked afresh. An
      // `agy` without it keeps its browser sign-in on this computer, and is refused from another one.
      if (!newSession && (session.remote || await this.terminalLoginSupported())) {
        this.acp.close(process)
        await this.terminalLogin(session, live)
        session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: 'Checking the sign-in…' })
        active = this.acp.launch('sign_in')
        const checking = active
        live.addEventListener('abort', () => this.acp.close(checking), { once: true })
        await this.acp.initialize(active)
        newSession = await this.openSignedIn(active, cwd)
        if (!newSession) throw new Error('Antigravity finished its sign-in, but its agent still asks for one. Try again.')
      }
      if (!newSession) {
        session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: 'Starting Google sign-in…' })
        await process.connection.agent.request(methods.agent.authenticate, { methodId: ANTIGRAVITY_AUTH_METHOD })
        newSession = await process.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      }
      session.abort.signal.throwIfAborted()
      const models = await this.listedModels(active, newSession, live)
      session.abort.signal.throwIfAborted()
      if (!this.recordSignIn(models)) throw new Error('Google agent did not confirm account model access')
      return { success: true, sessionId: session.sessionId }
    } catch (error) {
      const cancelled = session.abort.signal.aborted
      return { success: false, sessionId: session.sessionId, error: cancelled ? 'Login cancelled' : error instanceof Error ? error.message : String(error) }
    } finally { ended.abort() }
  }

  /** Whether this `agy` has its terminal sign-in (`agy acp --login`). */
  private async terminalLoginSupported(): Promise<boolean> {
    const runtime = this.runtime()
    return this.options.loginIn !== undefined || (runtime !== undefined && (await readAgyAcpFlags(runtime.binary)).login)
  }

  /**
   * `agy acp --login`, for a sign-in on this computer or started on another one: its Google link goes to the person's browser, the code
   * Google's page then shows is pasted there and typed in here. Resolves once it exits successfully; rejects with its
   * reason otherwise. An `agy` without it is refused with what to do, never sent to its browser sign-in on this computer.
   */
  private async terminalLogin(session: LoginSession, signal: AbortSignal): Promise<void> {
    const supported = await this.terminalLoginSupported()
    signal.throwIfAborted()
    if (!supported) throw new Error('This version of Antigravity can sign in only in a browser on the computer it runs on. Update Antigravity there, or sign in on that computer.')
    session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: 'Starting Google sign-in…' })
    await new Promise<void>((resolve, reject) => {
      // Withdraws the paste field once the sign-in ends, however it ends.
      const answering = new AbortController()
      const asking = AbortSignal.any([signal, answering.signal])
      let state: string | undefined
      let reason: string | undefined
      let run: AntigravityLoginRun | undefined
      let settled = false
      const settle = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        answering.abort()
        signal.removeEventListener('abort', cancel)
        if (error) reject(error)
        else resolve()
      }
      const cancel = () => {
        run?.stop()
        settle(new Error('Login cancelled'))
      }
      const timer = setTimeout(() => {
        run?.stop()
        settle(new Error('Sign-in timed out. Start it again.'))
      }, ANTIGRAVITY_TERMINAL_LOGIN_TIMEOUT_MS)
      timer.unref?.()
      signal.addEventListener('abort', cancel, { once: true })
      const ask = async (link: string, expected: string) => {
        const interaction = session.createAuthCallbacks()
        let instructions = 'Sign in with Google in your browser. Google then shows a code: paste it here.'
        while (!asking.aborted) {
          interaction.notify({ type: 'auth_url', url: link, instructions })
          let value: string
          try {
            value = await interaction.prompt({ type: 'manual_code', message: 'Paste the code Google shows, or the address of the page you land on', signal: asking })
          } catch { return }
          try {
            const answer = terminalLoginAnswer(value, expected)
            run?.answer(answer)
            session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: 'Checking the code…' })
            return
          } catch (error) {
            instructions = error instanceof Error ? error.message : String(error)
          }
        }
      }
      try {
        run = this.loginLauncher()({
          line: (text) => {
            const trimmed = text.trim()
            if (/^(couldn't log in|error)\b/i.test(trimmed)) reason = trimmed
            const link = /https:\/\/\S+/.exec(trimmed)?.[0]
            const found = link && !state ? terminalLoginState(link) : undefined
            if (!link || !found || settled) return
            state = found
            void ask(link, found)
          },
          exit: (code) => {
            if (signal.aborted) return settle(new Error('Login cancelled'))
            if (code === 0) return settle()
            if (reason) return settle(new Error(terminalLoginFailure(reason)))
            settle(new Error(state ? `Antigravity did not sign in (exit code ${code ?? 'unknown'}). Try again.` : 'Antigravity stopped before it showed a Google sign-in link. Try again.'))
          }
        })
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * Lists the models of a newly opened session with their reasoning levels. Native `agy` includes
   * every `<model>-<level>` combination in `models.availableModels`, so `modelOptions` extracts all
   * models' efforts in zero extra calls. If an agent advertises `thought_level` in `configOptions`
   * without `models.availableModels`, each remaining model is probed on this throwaway session.
   */
  private async listedModels(active: AcpProcess, session: NewSessionResponse, signal?: AbortSignal): Promise<LlmModelOption[]> {
    let models = modelOptions(session as Pick<NewSessionResponse, 'configOptions'> & Record<string, unknown>)
    if (!models.length || hasAvailableModelList(session) || !thoughtConfigOption(session)) return models
    const selector = session.configOptions?.find((option) => option.id === 'model' && option.type === 'select')
    const currentId = selector && selector.type === 'select' ? selector.currentValue : undefined
    for (const model of models) {
      if (signal?.aborted) break
      if (model.id === currentId) continue
      try {
        const response = await active.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: 'model',
          value: model.id
        })
        const updatedOptions = (response as { configOptions?: unknown } | null)?.configOptions
        if (Array.isArray(updatedOptions) && updatedOptions.length > 0) {
          models = mergeModelOptions(models, modelOptions({ configOptions: updatedOptions }), updatedOptions)
        }
      } catch {
        // Keep the model entry without probed efforts if switching to it fails.
      }
    }
    return models
  }

  /** A session opened without signing in: the existing sign-in works. Undefined when `agy` asks for one. */
  private async openSignedIn(process: AcpProcess, cwd: string): Promise<NewSessionResponse | undefined> {
    try {
      return await process.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
    } catch (error) {
      if (isAuthRequired(error)) return undefined
      throw error
    }
  }

  /**
   * An entry's own home opened a session before Mousse recorded a sign-in there. Either the sign-in is in the home (a
   * sign-in `agy` saved before Mousse could record it: it was interrupted, or listing the models failed), or it came
   * from outside every home (the computer's keyring, for an `agy` that ignores `AGY_FILE_TOKEN_ENV`). A scratch home
   * with nothing in it tells them apart: when it opens a session too, the sign-in is not the entry's and is refused.
   */
  private async sharesSignIn(cwd: string): Promise<boolean> {
    if (!this.options.entry || this.settings.homeSignIn) return false
    return this.signInOutsideHome(cwd)
  }

  /** Whether `agy` opens a session in a new, empty home: then its sign-in is kept outside every home. */
  private async signInOutsideHome(cwd: string): Promise<boolean> {
    const scratch = join(this.profileDir, 'sign-in-check', randomUUID())
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const active = this.connectionsIn(scratch)({ purpose: 'models', handlers: { requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) } })
    try {
      await initializeAgent(active.connection, { clientFs: false, label: ANTIGRAVITY_LABEL, strictProtocol: true })
      try {
        await active.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
        return true
      } catch (error) {
        if (isAuthRequired(error)) return false
        throw error
      }
    } finally {
      closeAcpConnection(active)
      await removeAgentHome(scratch).catch(() => undefined)
    }
  }

  /** Why the entry cannot be signed in to an account of its own, when a check found that. */
  isolationProblem(): string | undefined {
    return this.isolationError
  }

  /** Records a sign-in the agent confirmed with the account's models; false when it listed none. */
  private recordSignIn(models: LlmModelOption[]): boolean {
    if (!models.length) return false
    this.signInGeneration += 1
    this.isolationError = undefined
    this.settings = { ...this.settings, nativeSignedIn: true, ...(this.options.entry ? { homeSignIn: true } : {}), models, modelsRefreshedAt: new Date().toISOString() }
    this.save()
    return true
  }

  /**
   * Whether `agy` already has a Google sign-in on this computer: one session opened without signing
   * in (the agent decides; Mousse never reads its credentials). Run on an explicit check (Add,
   * Check again, after install), never at start-up. True once recorded.
   */
  checkSignedIn(cwd: string = this.profileDir): Promise<boolean> {
    if (this.signedIn()) return Promise.resolve(true)
    if (this.stopped || this.settingsError || !this.binary()) return Promise.resolve(false)
    this.signInCheck ??= (async () => {
      const active = this.acp.launch('models')
      try {
        await this.acp.initialize(active)
        const opened = await this.openSignedIn(active, cwd)
        if (opened && await this.sharesSignIn(cwd)) {
          this.isolationError = SHARED_SIGN_IN_MESSAGE
          this.notifyChanged()
          return false
        }
        if (!opened || !this.recordSignIn(await this.listedModels(active, opened))) return false
        this.notifyChanged()
        return true
      } catch {
        return false
      } finally {
        this.acp.close(active)
        this.signInCheck = undefined
      }
    })()
    return this.signInCheck
  }

  /** Record the committed head entry cursor for the owning turn. */
  commitConversation(threadId: string, headEntryId: string | null): void {
    this.acp.commitConversation(threadId, headEntryId)
  }

  /** The head cursor a turn that did not finish left (`AcpSessions.commitInterrupted`). */
  commitInterrupted(threadId: string, headEntryId: string | null): void {
    this.acp.commitInterrupted(threadId, headEntryId)
  }

  /** Per-thread private working directory for standalone ("No Project") chats. */
  standaloneWorkspace(threadId: string): string {
    return ensureThreadWorkspace(threadWorkspaceFolder(this.profileDir, threadId))
  }

  /** A turn on the thread's agent session (see `AcpSessions.chat`). */
  async chat(input: AcpChatInput): Promise<string> {
    input.signal?.throwIfAborted()
    if (!this.configured()) throw new Error('Antigravity is not signed in')
    // An added entry's bot launch reads which flags this `agy` takes, once per executable (`antigravityPrivateBotArgs`).
    const runtime = this.runtime()
    if (input.botAuthority && this.options.entry && runtime && !this.options.connect && !this.options.connectIn) {
      await readAgyAcpFlags(runtime.binary)
      input.signal?.throwIfAborted()
    }
    return this.acp.chat(input)
  }

  /**
   * `acp:antigravity` (`acpOneShot` with this preset's launch): the runner's request on a fresh agent process and
   * session in a place of its own (`oneShot/places.ts`), its record first, then its folder. The session's workspace and
   * the process's folder are the place's `work`; on `agy` its `--gemini-dir` is the place's empty `home` and it reads
   * settings of its own (`antigravityConnectionFactory`, #1936). Every permission, file, terminal, question or unknown
   * request and every tool reported ends the request (`AcpSessions.oneShot`), and so does a quota notice sent as the
   * answer. The settings folder and the session's files are the place's typed leftovers
   * (`ANTIGRAVITY_LEFTOVER_RULES`). Once the tree has gone, with proof, anything written in `work` fails the request and
   * the place is removed with its leftovers; without proof all of it is left to the places sweep.
   */
  oneShotTransport(spec: Pick<OneShotSpec, 'model'>): OneShotTransport {
    return {
      send: async (wire, events, signal) => {
        const run = await this.runInPlace({
          launching: (executable) => events.launching(executable),
          request: {
            model: spec.model, system: wire.system, prompt: wire.prompt, ...(wire.images?.length ? { images: wire.images } : {}), signal,
            onActivity: () => events.activity(),
            onText: (chunk) => events.text(chunk),
            beforePrompt: () => events.sending()
          }
        })
        const failure = run.failure ?? unsealed(run)
        if (failure !== undefined) throw failure
        return run.text
      }
    }
  }

  /** The pictures this account's plan makes (`images.ts`); none until it is signed in and has listed its models. */
  imageModels(): readonly ImageModelFacts[] {
    return this.configured() && this.models().length ? ANTIGRAVITY_IMAGE_MODELS : []
  }

  /**
   * One picture (`DriverRuntime.generateImage`), by `agy`'s own image subagent in a single request of its own, sealed as
   * a title's is except for the tools of `AntigravityPictureTools`. The run ends at the first whole picture in the
   * session's folder: the subagent would look at it, and may make another. It is never sent again. A picture there when
   * the run ended by itself, or was lost, is taken too; none is from a run that used another tool.
   */
  async generateImage(spec: ImageRequestSpec, signal: AbortSignal): Promise<GeneratedImage> {
    const agent = antigravityPictureAgent(this.models())
    if (!agent) throw new ImageRequestError('unsupported', 'Antigravity lists no model.')
    const tools = new AntigravityPictureTools()
    const made = new AbortController()
    let sent = false
    let picture: GeneratedImage | undefined
    let look = (_last: boolean): void => {}
    let looking: ReturnType<typeof setInterval> | undefined
    const failed = (failure: unknown, text = '') => pictureFailure({ asked: tools.asked, sent, failure, text })
    const run = await this.runInPlace({
      picture: true,
      launching: () => {},
      request: { model: agent, system: '', prompt: antigravityPicturePrompt(spec), signal: AbortSignal.any([signal, made.signal]), onActivity: () => {}, beforePrompt: () => { sent = true }, allowsTool: tools.allows },
      onSession: (folder, own) => {
        const find = pictureIn(folder)
        look = (last) => {
          for (const session of subagentSessions(folder)) {
            tools.started = true
            own(session)
          }
          picture ??= find(last)
          if (!picture) return
          tools.started = true
          made.abort()
        }
        looking = setInterval(() => look(false), PICTURE_LOOK_MS)
      },
      ended: () => {
        clearInterval(looking)
        look(true)
      }
    }).catch((error: unknown) => {
      signal.throwIfAborted()
      throw failed(error)
    })
    signal.throwIfAborted()
    // Another tool may have put that file there: a run that broke its seal gives no picture. One lost after it does.
    const broken = isToolRefusal(run.failure) ? run.failure : unsealed(run)
    if (picture && broken === undefined) return picture
    throw failed(broken ?? run.failure, run.text)
  }

  /**
   * One request in a place of its own: its record first, then its folder, the agent (`AcpSessions.oneShot`), and the
   * place's removal with its leftovers once the tree has gone. Gives what the agent wrote, or why it failed.
   */
  private async runInPlace(run: {
    request: Omit<OneShotInput, 'cwd' | 'onSession' | 'signInUnverified'>
    picture?: true
    launching(executable: string): void
    /** The session opened: its folder in `agy`'s app data. `own` makes the files of a subagent's session this place's too. */
    onSession?(folder: string, own: (sessionId: string) => void): void
    /** The agent has ended, and its files are still there. */
    ended?(): void
  }): Promise<{ text: string; failure?: unknown; reaped: boolean; written?: string }> {
    const { signal } = run.request
    signal.throwIfAborted()
    if (!this.configured()) throw harnessAppError({ code: 'signed_out', message: SIGN_IN_REQUIRED_MESSAGE })
    const runtime = this.runtime()
    // Its own launch reads which flags this `agy` takes, once per executable (`antigravityOneShotArgs`).
    if (runtime && !this.options.connect && !this.options.connectIn) await readAgyAcpFlags(runtime.binary)
    signal.throwIfAborted()
    const place = reservePlace(this.profileHome, { route: 'acp:antigravity', instanceId: this.instanceId })
    const work = join(place.dir, 'work')
    const appData = join(antigravityGeminiHome(this.geminiRoot), ANTIGRAVITY_APP_DATA_DIR)
    const held: OneShotPlace = { place, ...(run.picture ? { picture: true } : {}), launching: run.launching }
    // A session's files are this place's once its saved conversation names the place.
    const own = (sessionId: string) => { for (const leftover of sessionLeftovers(appData, sessionId)) addLeftover(place, leftover) }
    const subagents = new Set<string>()
    const ownSubagent = (sessionId: string) => {
      if (subagents.has(sessionId)) return
      subagents.add(sessionId)
      // Not recorded (a full disk): its files stay, and the request goes on.
      try { own(sessionId) } catch { /* kept */ }
    }
    let text = ''
    let failure: unknown
    try {
      mkdirSync(work, { recursive: true, mode: 0o700 })
      // Recorded before `agy` can write it: its settings folder, named after the place.
      addLeftover(place, settingsLeftover(appData, place.id))
      this.oneShotPlaces.set(work, held)
      text = await this.acp.oneShot({
        ...run.request,
        cwd: work,
        onSession: (sessionId) => {
          own(sessionId)
          run.onSession?.(join(appData, 'brain', sessionId), ownSubagent)
        },
        // An added entry's sign-in is a file kept in its app data, which its single-request launch keeps; not seen on a real one.
        ...(this.options.entry ? { signInUnverified: true } : {})
      })
    } catch (error) {
      failure = error
    } finally {
      this.oneShotPlaces.delete(work)
    }
    run.ended?.()
    const released = await releasePlace(place, held.proc, ANTIGRAVITY_LEFTOVER_RULES, { written: 'work' })
    return { text, reaped: released.reaped, ...(failure !== undefined ? { failure } : {}), ...(released.written !== undefined ? { written: released.written } : {}) }
  }

  /** Explicit model-picker refresh; never run this from background health checks. */
  async refreshModels(cwd: string): Promise<LlmModelOption[]> {
    if (!this.configured()) throw new Error('Antigravity is not signed in')
    const active = this.acp.launch('models')
    try {
      await this.acp.initialize(active)
      const session = await active.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      const models = await this.listedModels(active, session)
      if (!models.length) throw new Error('Google agent did not return account models')
      this.settings.models = models
      this.settings.modelsRefreshedAt = new Date().toISOString()
      this.save()
      return models
    } catch (error) {
      throw this.acp.authRequiredError(active, error) ?? error
    } finally { this.acp.close(active) }
  }

  /** Drops the saved ACP session of `threadId`; its next turn starts a new one with the history in the prompt. */
  forgetConversation(threadId: string): void {
    this.acp.forgetConversation(threadId)
  }

  /** Where live ACP processes report background work, task ends and reactive continuation turns. */
  setLiveHost(host: LiveProcessHost | null): void {
    this.acp.setLiveHost(host)
  }

  /** The reactive continuation turn `threadId`'s live process is running now, if any. */
  inFlightContinuation(threadId: string): { id: string; discarded: boolean } | undefined {
    return this.acp.inFlightContinuation(threadId)
  }

  /** Whether `threadId`'s live process still holds a reactive continuation waiting to run. */
  hasContinuation(threadId: string, id?: string): boolean {
    return this.acp.hasContinuation(threadId, id)
  }

  /** Drops reactive continuations held by `threadId`'s live process. */
  discardContinuations(threadId: string, id?: string): void {
    this.acp.discardContinuations(threadId, id)
  }

  /** Stops any background work or active turn on `threadId`'s live ACP process. */
  stopThread(threadId: string): 'stopped' | 'not_active' {
    return this.acp.stopThread(threadId)
  }

  /** The installation's install, whichever profile started it: running, and its latest progress line. */
  installState(): { installing: boolean; progress?: string } {
    return antigravityInstallState(this.installationHome)
  }

  /** Whether the profile completed a sign-in on the runtime that runs now, which the agent has not since refused. */
  signedIn(): boolean {
    return this.settings.nativeSignedIn === true
  }

  /**
   * The signed-in Google account's email, read from what `agy` itself wrote in this entry's home, never from the
   * keyring or the network. An added entry's sign-in is a file in its own app data (`privateSignInEnv`;
   * `id_token_email`, seen in agy 1.5.26); only that field is kept. The first entry signs in from this computer's
   * keyring, so a token file in its home may be an older sign-in and is not read: its email is the one `agy` logged
   * when it last started in this home (`agyLoggedEmail`), which an added entry also falls back to. Native `agy` only.
   */
  accountEmail(): string | undefined {
    const appData = join(antigravityGeminiHome(this.geminiRoot), ANTIGRAVITY_APP_DATA_DIR)
    if (this.options.entry) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(appData, ANTIGRAVITY_TOKEN_FILE), 'utf8'))
        const email = parsed && typeof parsed === 'object' ? (parsed as { id_token_email?: unknown }).id_token_email : undefined
        if (typeof email === 'string' && accountEmail(email)) return accountEmail(email)
      } catch {
        // No sign-in file: the log may still name the account.
      }
    }
    return agyLoggedEmail(join(appData, 'log'))
  }

  /** Models of the last sign-in or refresh. */
  models(): LlmModelOption[] {
    return this.settings.models ?? []
  }

  /** When the agent last listed the models, kept with them across restarts. */
  modelsRefreshedAt(): string | undefined {
    if (!this.settings.models?.length) return undefined
    return this.settings.modelsRefreshedAt
  }

  /**
   * Signs the agent out. On the first entry's `agy` that is this computer's `agy` sign-in, which every profile shares.
   * An entry with a home of its own deletes the agent's folders in that home instead (its sign-in file with them):
   * `agy`'s own sign-out may also clear the computer's keyring, which is another entry's sign-in.
   */
  async logout(): Promise<void> {
    for (const session of this.loginSessions) session.abort.abort()
    this.closeAll()
    // A sign-in file still in the home would stay signed in: a failed delete fails the sign-out, and nothing is reset.
    if (this.options.entry) await this.deleteAgentFolders()
    try {
      if (!this.options.entry && this.binary()) {
        const active = this.acp.launch('sign_out')
        try {
          await this.acp.initialize(active)
          await active.connection.agent.request(methods.agent.logout, {})
        } finally { this.acp.close(active) }
      }
    } catch {
      // A revoked or expired Google session makes the agent refuse (or ask for sign-in again); the local reset below is what counts.
    } finally {
      this.settings.nativeSignedIn = false
      delete this.settings.homeSignIn
      this.isolationError = undefined
      this.settings.models = []
      delete this.settings.modelsRefreshedAt
      this.rememberSessions(Object.entries(this.settings.sessions ?? {}).map(([threadId, saved]) => [saved.sessionId, threadId]))
      this.settings.sessions = {}
      this.save()
      this.notifyChanged()
    }
  }

  /**
   * Deletes the entry's agent folders (`gemini-home`, `bot-gemini-home`) with the sign-in file in them, after its
   * processes were closed. The links to the user's skills are removed first, so the delete never follows them.
   */
  private async deleteAgentFolders(): Promise<void> {
    await removeAgentHome(this.geminiRoot, ['gemini-home', 'bot-gemini-home'])
  }

  /**
   * Removing an entry with a home of its own deletes that home, the agent's folders and its Google sign-in with it,
   * and nothing outside it. The first entry has no home of its own: its removal deletes nothing of `agy`'s.
   */
  async deleteHome(): Promise<void> {
    if (!this.options.entry) return
    for (const session of this.loginSessions) session.abort.abort()
    this.closeAll()
    await this.deleteAgentFolders()
    await rm(this.options.entry.home, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
  }

  /**
   * The account's plan limits, as `agy -p /usage --output-format json` reports them: the same `agy`
   * and the same folders as Mousse's runs, so it answers for the same sign-in on every system (on
   * Linux without D-Bus, `agy` keeps the sign-in in a file under those folders). Only when the usage
   * page asks; `agy` itself asks Google. Refused below `AGY_USAGE_MIN_VERSION`, where `/usage` would
   * run a turn, and never again for an `agy` whose reply reported one.
   */
  usage(signal: AbortSignal): Promise<RuntimeUsage> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    if (!this.usageReading) {
      const controller = new AbortController()
      this.usageController = controller
      const timer = setTimeout(() => controller.abort(new Error('The usage did not arrive in time.')), AGY_USAGE_DEADLINE_MS)
      timer.unref?.()
      this.usageReading = this.readUsage(controller.signal).finally(() => {
        clearTimeout(timer)
        if (this.usageController === controller) {
          this.usageController = undefined
          this.usageReading = undefined
        }
      })
    }
    const shared = this.usageReading
    return new Promise<RuntimeUsage>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      shared.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) }
      )
    })
  }

  private async readUsage(signal: AbortSignal): Promise<RuntimeUsage> {
    const runtime = this.runtime()
    if (!runtime) throw new Error(NOT_INSTALLED_MESSAGE)
    const env = withoutAgySelfUpdate(withUserEnv(scrubbedAntigravityEnv(process.env), storedCliEnv(this.launchSettings())))
    if (this.options.entry) privateSignInEnv(env)
    const managed = this.managedRuntime()
    const version = managed?.path === runtime.binary ? managed.version : await this.versions.version(directLaunch(runtime.binary), env)
    const refusal = agyUsageRefusal(version)
    if (refusal) throw new Error(refusal)
    const stopped = this.settings.usageStopped
    if (stopped && stopped.binary === runtime.binary && stopped.version === version) throw new AgyUsageTurnError()
    const geminiHome = join(this.geminiRoot, 'gemini-home')
    const cwd = join(this.profileDir, 'usage')
    const temp = join(this.profileHome, 'antigravity-tmp', randomUUID())
    for (const dir of [geminiHome, cwd, temp]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    env.GEMINI_HOME = geminiHome
    if (process.platform === 'win32') { env.TEMP = temp; env.TMP = temp } else env.TMPDIR = temp
    try {
      // Root flags take underscores under `-p`; `agy acp` takes the same folders with hyphens.
      const stdout = await (this.options.runAgy ?? runAgy)(runtime.binary,
        ['--gemini_dir', geminiHome, '--app_data_dir', ANTIGRAVITY_APP_DATA_DIR, '-p', '/usage', '--output-format', 'json'], { env, cwd, signal })
      return parseAgyUsage(stdout)
    } catch (error) {
      if (error instanceof AgyUsageTurnError && version) {
        this.settings.usageStopped = { binary: runtime.binary, version }
        this.save()
      }
      throw error
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  /** The executable path, launch args and environment set in Settings → Providers. */
  async cliConfig(): Promise<CliProviderConfig> {
    const install = this.installState()
    const resolvedBinaryPath = this.binary()
    const stored = this.launchSettings()
    // A Mousse install is verified by hash, so its version is known without starting it.
    const managed = this.managedRuntime()
    const version = resolvedBinaryPath && resolvedBinaryPath === managed?.path
      ? managed.version
      : await this.versions.version(resolvedBinaryPath ? directLaunch(resolvedBinaryPath) : undefined, withUserEnv(process.env, storedCliEnv(stored)))
    return {
      instanceId: ANTIGRAVITY_INSTANCE_ID,
      ...(stored.binaryPath ? { binaryPath: stored.binaryPath } : {}),
      ...(resolvedBinaryPath ? { resolvedBinaryPath } : {}),
      ...(version ? { version } : {}),
      args: storedCliArgs(stored),
      env: storedCliEnv(stored),
      // Independent of whether the instance is enabled, which `listConfigured` is not.
      signedIn: this.configured(),
      ...(install.installing ? { installing: true, ...(install.progress ? { installProgress: install.progress } : {}) } : {})
    }
  }

  /** Checks launch settings before the gateway saves them: the `agy` executable. */
  validateLaunch(patch: CliProviderConfigPatch): void {
    if (typeof patch.binaryPath === 'string') manualAntigravityBinary(requireExecutable(patch.binaryPath, 'Antigravity'))
  }

  /** Why the settings file cannot be used, while that lasts (it is never overwritten then). */
  settingsProblem(): string | undefined {
    return this.settingsError
  }

  /**
   * The launch settings changed. A thread's agent process is kept between turns, so idle ones close
   * now and a busy one is replaced on that thread's next turn (resuming its ACP session).
   */
  launchChanged(): void {
    this.userAgyFound = undefined
    this.relaunchAfterSettingsChange()
  }

  /** Idle agent processes close now; a busy one is replaced on that thread's next turn. */
  private relaunchAfterSettingsChange(): void {
    this.launchGeneration += 1
    this.acp.closeIdle()
  }

  /** The saved sign-in no longer works; the row shows Signed out with a Sign in button. */
  private markSignedOut(): void {
    if (!this.signedIn() && !this.settings.models?.length) return
    this.settings.nativeSignedIn = false
    this.settings.models = []
    delete this.settings.modelsRefreshedAt
    this.save()
    this.notifyChanged()
  }

  private notifyChanged(): void {
    if (this.stopped) return
    try { this.hooks.changed?.() } catch { /* a listener must not break provider work */ }
  }

  /**
   * Installs the `agy` release Google's update feed names now into the installation. Install and
   * sign-in are separate: this never starts a sign-in. A manual executable path is dropped so the
   * installed `agy` is used.
   */
  async install(onProgress?: AntigravityInstallProgress): Promise<CliProviderConfig> {
    if (this.stopped) throw new Error('Antigravity provider is stopped')
    if (this.installing) throw new Error('Antigravity is already being installed')
    const abort = new AbortController()
    this.installing = abort
    try {
      await runSharedAntigravityInstall(this.installationHome, abort.signal, onProgress, (signal, progress) => this.installNative(signal, progress))
      // A cancel that lands after the download leaves the settings alone.
      abort.signal.throwIfAborted()
      // The manual path is dropped from the instance config (and its mirror) through the gateway.
      if (this.launchSettings().binaryPath && this.options.saveLaunch) await this.options.saveLaunch({ binaryPath: null })
      this.relaunchAfterSettingsChange()
      return await this.cliConfig()
    } catch (error) {
      if (abort.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw new Error('Antigravity install cancelled')
      throw error
    } finally {
      if (this.installing === abort) this.installing = undefined
      // The install is over for every profile, but this one's settings changed just now.
      this.notifyChanged()
    }
  }

  /** The release before the one Mousse's own install runs, kept on disk for Roll back, while that install is what runs. */
  keptVersion(): string | undefined {
    if (!this.managedRuntime()) return undefined
    return keptNativeRuntime(this.installationHome, this.nativeTarget(), this.withdrawn())?.version
  }

  /** Roll back Mousse's own install to the release it kept (`restoreNativeAntigravity`); the agent starts again on it. */
  async restore(onProgress?: AntigravityInstallProgress): Promise<void> {
    if (this.stopped) throw new Error('Antigravity provider is stopped')
    if (this.installing) throw new Error('Antigravity is already being installed')
    const target = this.nativeTarget()
    if (!target || !this.managedRuntime()) throw new Error('Mousse no longer has the earlier Antigravity on disk.')
    const abort = new AbortController()
    this.installing = abort
    try {
      const verify = this.options.native?.verify
      await runSharedAntigravityInstall(this.installationHome, abort.signal, onProgress, (signal, progress) =>
        restoreNativeAntigravity(this.installationHome, { target, withdrawn: this.withdrawn(), signal, progress: (message) => progress(message), ...(verify ? { verify } : {}) }))
      this.relaunchAfterSettingsChange()
    } finally {
      if (this.installing === abort) this.installing = undefined
      this.notifyChanged()
    }
  }

  /** Stops the install running in this installation, whichever profile started it; false when none is running. */
  cancelInstall(): boolean {
    return cancelAntigravityInstall(this.installationHome)
  }

  /** Installs the release Google's feed names now; the feed must answer. */
  private async installNative(signal: AbortSignal, progress: AntigravityInstallProgress): Promise<void> {
    const target = this.nativeTarget()
    if (!target) throw new Error('Google publishes no Antigravity CLI for this computer.')
    const release = await this.readFeed(true)
    if (!release) throw new Error('Google\'s Antigravity update feed could not be read. Try again later.')
    const { fetch: fetchFile, verify } = this.options.native ?? {}
    await installNativeAntigravity(this.installationHome, {
      release, target, signal, progress, withdrawn: this.withdrawn(),
      ...(fetchFile ? { fetch: fetchFile } : {}), ...(verify ? { verify } : {})
    })
  }

  /** Whether Mousse's own install is what runs (or would, once installed): Mousse keeps it current. */
  private managesRuntime(): boolean {
    const runtime = this.runtime()
    return runtime ? runtime.source === 'managed' : !this.launchSettings().binaryPath
  }

  /**
   * Whether Update can bring what runs to the feed's release: Mousse's own install, or the user's own
   * `agy` (its owner command, `agy update`). A manual path is the user's to keep.
   */
  private feedApplies(): boolean {
    return this.managesRuntime() || this.runtime()?.source === 'user'
  }

  /**
   * The release Google's feed names for this computer, read at most every `FEED_TTL_MS` unless
   * `now`. Undefined when it could not be read or names no usable release. Read only while Mousse's
   * own install or the user's own `agy` is what runs. When it names a newer release than Mousse's own
   * install and no turn is running, the update installs on its own; the user's `agy` waits for Update.
   */
  private readFeed(now = false): Promise<NativeRelease | undefined> {
    const target = this.nativeTarget()
    if (!target || (!now && !this.feedApplies())) return Promise.resolve(this.feed?.value)
    const clock = this.options.native?.now ?? Date.now
    if (!now && this.feed && clock() - this.feed.at < FEED_TTL_MS) return Promise.resolve(this.feed.value)
    if (this.feedReading) return this.feedReading
    const fetchFile = this.options.native?.fetch ?? (underTest() ? undefined : fetch)
    if (!fetchFile) return Promise.resolve(undefined)
    const before = this.feed?.value?.version
    this.feedReading = readVendorFeed(`${NATIVE_FEED_BASE}/${target}.json`, fetchFile)
      .then((raw) => {
        const value = raw === undefined ? undefined : parseVendorFeed(raw, target)
        this.feed = { value, at: clock() }
        if (value?.version !== before) this.notifyChanged()
        if (!now) this.updateWhenIdle()
        return value
      })
      .finally(() => { this.feedReading = undefined })
    return this.feedReading
  }

  /** Installs the feed's release on its own when Mousse's install runs, is older, and nothing is running. */
  private updateWhenIdle(): void {
    if (this.stopped || this.heldAgy || this.installing || this.acp.busy() || !this.updateAvailable()) return
    // The version Roll back left waits for Update.
    if (this.feed?.value?.version === declinedNativeVersion(this.installationHome)) return
    void this.install().catch(() => undefined)
  }

  /** The feed names a release that is not the one Mousse's own install runs now. */
  private updateAvailable(): boolean {
    const release = this.feed?.value
    const runtime = this.runtime()
    if (!release || runtime?.source !== 'managed' || nativeReleaseRefusal(release, this.withdrawn())) return false
    const running = this.managedRuntime()?.version
    return running !== release.version
  }

  /**
   * The version Update brings, while Mousse's own install or the user's own `agy` is what runs: the
   * feed's release. A manual path is the user's, so it gets none. Reading it starts a feed check when
   * one is due.
   */
  latestVersion(): string | undefined {
    if (!this.feedApplies()) return undefined
    void this.readFeed()
    const release = this.feed?.value
    if (!release || nativeReleaseRefusal(release, this.withdrawn())) return undefined
    return release.version
  }

  /** The managed install when it is the executable this entry uses. */
  managedRuntime(): { path: string; version: string } | undefined {
    if (this.launchSettings().binaryPath || this.userAgy()) return undefined
    const native = this.nativeRuntime()
    return native ? { path: native.binary, version: native.version } : undefined
  }

  closeAll(): void { this.acp.closeAll() }
  stop(): void {
    this.stopped = true
    this.installing?.abort()
    this.usageController?.abort()
    this.unsubscribeInstall()
    for (const session of this.loginSessions) session.abort.abort()
    this.acp.stop()
  }
}

/**
 * Deletes the agent folders `folders` of a home Mousse owns (every one when absent: the home itself). The links to the
 * user's skills are unlinked first, but only where the folder holding the link really is inside the home: a folder
 * that is itself a link (`gemini-home/config` to the user's own config folder) leads outside, and nothing there is
 * touched. The delete then removes links as entries, never following them.
 */
async function removeAgentHome(home: string, folders?: readonly string[]): Promise<void> {
  let realHome: string
  try { realHome = realpathSync(home) } catch { return }
  for (const folder of folders ?? ['gemini-home', 'bot-gemini-home']) {
    const dir = join(home, folder)
    for (const part of SKILL_LINKS) {
      const link = join(dir, ...part)
      try {
        const parent = relative(realHome, realpathSync(join(dir, ...part.slice(0, -1))))
        if (parent.startsWith('..') || isAbsolute(parent)) continue
        if (lstatSync(link).isSymbolicLink()) unlinkSync(link)
      } catch { /* no link there */ }
    }
    // A closing agent may hold its files a moment longer on Windows.
    if (folders) await rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
  }
  if (!folders) await rm(home, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
}

/** `agy`'s own log line naming the account it signed in with at start (agy 1.5.30: `applyAuthResult: email=<email>, ...`). */
const AGY_AUTH_LINE = /applyAuthResult: email=([^\s,]+),/g
/** `agy`'s log names: `cli-<YYYYMMDD_HHMMSS>.log` and `acp-server-<YYYYMMDD_HHMMSS>-<pid>.log`. */
const AGY_LOG_NAME = /^(?:cli|acp-server)-(\d{8}_\d{6})(?:-\d+)?\.log$/
/** The newest logs looked at: a launch that names no account (a sign-out, a failed start) is passed over, not many. */
const AGY_LOGS_READ = 8
/** The start of a log holds its sign-in line; more than any log's start. */
const AGY_LOG_HEAD_BYTES = 256 * 1024

/**
 * The email `agy` last logged signing in with, in the log folder of its app data: the newest log (by the start time in
 * its name) that names one, its last such line. Undefined when none of the newest logs names a valid email.
 */
export function agyLoggedEmail(logDir: string): string | undefined {
  let names: string[]
  try { names = readdirSync(logDir) } catch { return undefined }
  const newest = names
    .map((name) => ({ name, at: AGY_LOG_NAME.exec(name)?.[1] }))
    .filter((entry): entry is { name: string; at: string } => Boolean(entry.at))
    .sort((a, b) => (a.at === b.at ? b.name.localeCompare(a.name) : b.at.localeCompare(a.at)))
    .slice(0, AGY_LOGS_READ)
  for (const { name } of newest) {
    let text: string
    try {
      const fd = openSync(join(logDir, name), 'r')
      try {
        const buffer = Buffer.alloc(AGY_LOG_HEAD_BYTES)
        text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0))
      } finally { closeSync(fd) }
    } catch { continue }
    const found = [...text.matchAll(AGY_AUTH_LINE)].map((match) => accountEmail(match[1])).filter(Boolean).at(-1)
    if (found) return found
  }
  return undefined
}
