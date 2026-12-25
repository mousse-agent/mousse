import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { harnessAppError, type HarnessCaps } from '../../../shared/harness/types'
import type { InstallOwner } from '../../../shared/harness/status'
import type { LlmModelOption } from '../../../shared/settings'
import { atomicWriteJsonSync } from '../../data/AtomicFs'
import type { ProviderCapabilities } from '../adapter'
import { cliLaunch } from '../cliConfig'
import type { AgentInstalls, InstalledAgent, RegistrySource } from '../agents/install'
import { DIST_DIR } from '../agents/receipt'
import type { AcpRegistry } from '../agents/registry'
import { decodeInstanceConfig, packageVersionCommand, type AuthReading, type DriverContext, type DriverRuntime, type HarnessDriver, type ManagedInstall } from '../driver'
import { cliNames, resolveCommand } from '../env'
import { LATEST_TTL_MS } from '../latest'
import { raceAbort, OpencodeServer, type OpencodeLaunch, type StartedServer } from '../opencode/server'
import { OpencodeSessions, type SavedOpencodeSession } from '../opencode/sessions'
import { OPENCODE_BOT_WITHHELD, OPENCODE_NATIVE_TOOLS, opencodeBotEnv } from '../opencode/botApprovals'
import { noCommandsBotSandbox } from '../../bots/sandbox/BotSandboxResolver'
import { AcpAdapter, type AcpTurnClient } from './acp/adapter'
import { ensureThreadWorkspace, threadWorkspaceFolder } from '../threadWorkspace'
import type { AcpChatInput } from '../acp/session'
import type { OpencodeClient } from '../opencode/client'
import { OPENCODE_MEMORY_ENV, askForRenewal, usesSignIn, handSignIn, hasOpencodeSignIn, opencodeDatabasePath, opencodeOneShotRoute, opencodeSignIns, sealedOpencodeTransport, type HandedSignIn, type OpencodeOneShotCache, type OpencodeSignIn } from '../opencode/oneShot'

/**
 * OpenCode on its own server API (`opencode serve`, `../opencode/`). It runs an executable the user sets, else the copy
 * Mousse installed from the ACP registry's `opencode` entry, else the `opencode` on PATH (OpenCode's installer folders
 * included, `opencodeStandalonePaths`). One server per entry starts on first use and closes after idling.
 *
 * OpenCode keeps its sign-ins in this computer's own data folder and has no home variable, so every entry shares them:
 * there is one entry, on the user's own OpenCode setup, and a sign-out in Mousse never signs OpenCode itself out.
 */

export const OPENCODE_LABEL = 'OpenCode'

/** The ACP registry entry a managed copy is installed from, and its folder under `agents/`. */
export const OPENCODE_AGENT_ID = 'opencode'

/** Set on every process of a managed copy: OpenCode must not replace files Mousse checks against its receipt. */
export const OPENCODE_MANAGED_ENV: Readonly<Record<string, string>> = Object.freeze({ OPENCODE_DISABLE_AUTOUPDATE: '1' })

/** OpenCode's npm package since 2.0 (`npm i -g @opencode/cli`). */
export const OPENCODE_NPM_PACKAGE = '@opencode/cli'
/** OpenCode's earlier npm package, still published as the 1.x line: its copies update within it. */
export const OPENCODE_LEGACY_NPM_PACKAGE = 'opencode-ai'

/**
 * OpenCode's Homebrew formulae: `opencode` in homebrew-core (2.x), and in OpenCode's tap
 * `anomalyco/tap/opencode` (the 1.x line) and `anomalyco/tap/opencode-v2` (2.x).
 */
const BREW_FORMULAE: ReadonlySet<string> = new Set(['opencode', 'opencode-v2'])
const OPENCODE_TAP = 'anomalyco/tap'

/**
 * Each package's folder in a `/`-separated, lower-case path: the package itself, or one of its
 * per-platform builds (`@opencode/cli-linux-x64`, `opencode-darwin-arm64`) its launcher runs.
 */
const PACKAGE_FOLDERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/node_modules\/@opencode\/cli(?:-[a-z0-9-]+)?\//, OPENCODE_NPM_PACKAGE],
  [/\/node_modules\/(?:opencode-ai|opencode-(?:linux|darwin|windows)(?:-[a-z0-9-]+)?)\//, OPENCODE_LEGACY_NPM_PACKAGE]
]

/** The one OpenCode package a path or a launcher script names; undefined for none, or both. */
function packageNamedIn(text: string): string | undefined {
  const normalized = text.replace(/\\/g, '/').toLowerCase()
  const named = PACKAGE_FOLDERS.filter(([folder]) => folder.test(normalized))
  return named.length === 1 ? named[0]![1] : undefined
}

/** A launcher script's text; a file larger than a script (the executable itself) is not read. */
function readLauncher(path: string): string | undefined {
  try {
    if (statSync(path).size > 64 * 1024) return undefined
    const bytes = readFileSync(path)
    // Bun's `.bunx` names its target in UTF-16.
    return bytes.includes(0) ? bytes.toString('utf16le') : bytes.toString('utf8')
  } catch {
    return undefined
  }
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * Which OpenCode package an npm, pnpm or bun copy came from. The executable's real path names it
 * (`lib/node_modules/opencode-ai/bin/opencode`, bun's `install/global/node_modules/...`); where PATH
 * holds a launcher instead (npm's `opencode.cmd` on Windows, pnpm's scripts, bun's `opencode.bunx`
 * beside its `.exe` on Windows), the launcher's text names it. Undefined when nothing does.
 */
export function opencodeNpmPackageOf(
  path: string,
  io: { realpath?: (path: string) => string | undefined; read?: (path: string) => string | undefined } = {}
): string | undefined {
  const target = (io.realpath ?? realPath)(path)
  for (const candidate of target ? [target, path] : [path]) {
    const named = packageNamedIn(candidate)
    if (named) return named
  }
  const read = io.read ?? readLauncher
  const launchers = /\.exe$/i.test(path) ? [path.replace(/\.exe$/i, '.bunx')] : [path]
  for (const launcher of launchers) {
    const text = read(launcher)
    const named = text ? packageNamedIn(text) : undefined
    if (named) return named
  }
  return undefined
}

/**
 * Which Homebrew formula a Homebrew copy came from, named as `brew info` and `brew upgrade` take it.
 * The keg it links to names the formula (`Cellar/opencode-v2/2.4.1/bin/opencode`); its install
 * record names the tap, since homebrew-core and OpenCode's tap both have an `opencode` (2.x and
 * 1.x). Undefined when the formula is not OpenCode's, or which `opencode` it is cannot be read.
 */
export function opencodeBrewFormulaOf(
  path: string,
  io: { realpath?: (path: string) => string | undefined; read?: (path: string) => string | undefined } = {}
): string | undefined {
  const target = ((io.realpath ?? realPath)(path) ?? path).replace(/\\/g, '/')
  const keg = /^(.*\/cellar\/([^/]+)\/[^/]+)\//i.exec(target)
  const name = keg?.[2]?.toLowerCase()
  if (!keg || !name || !BREW_FORMULAE.has(name)) return undefined
  let tap: unknown
  try {
    tap = (JSON.parse((io.read ?? readLauncher)(`${keg[1]}/INSTALL_RECEIPT.json`) ?? 'null') as { source?: { tap?: unknown } } | null)?.source?.tap
  } catch {
    tap = undefined
  }
  if (typeof tap === 'string' && tap) return tap === 'homebrew/core' ? name : `${tap}/${name}`
  // Only OpenCode's tap has `opencode-v2`.
  return name === 'opencode-v2' ? `${OPENCODE_TAP}/${name}` : undefined
}

/** The npm package or Homebrew formula an OpenCode copy came from (`HarnessDriver.packageOf`). */
export function opencodePackageOf(path: string, owner: InstallOwner): string | undefined {
  return owner === 'brew' ? opencodeBrewFormulaOf(path) : opencodeNpmPackageOf(path)
}

/**
 * The command that updates an OpenCode its owner installed, when Mousse knows one. A package
 * manager's copy updates within the package or formula it came from (`pkg`): none for an npm, pnpm
 * or bun copy when that is unknown; OpenCode's own upgrade for a Homebrew one.
 */
export function opencodeUpdateCommand(owner: InstallOwner, pkg?: string): string | undefined {
  switch (owner) {
    case 'standalone':
      return 'opencode upgrade'
    case 'brew':
      // OpenCode's own upgrade finds how it was installed, Homebrew included.
      return pkg ? `brew upgrade ${pkg}` : 'opencode upgrade'
    case 'npm':
      return pkg ? `npm install -g ${pkg}@latest` : undefined
    case 'pnpm':
      return pkg ? `pnpm add -g ${pkg}@latest` : undefined
    case 'bun':
      return pkg ? `bun add -g ${pkg}@latest` : undefined
    default:
      return undefined
  }
}

export interface OpencodeDriverOptions {
  /** Managed installs; without them (and `registry`) Mousse cannot install OpenCode. */
  agents?: AgentInstalls
  /** The ACP registry: which OpenCode version an install takes, and what a managed copy updates to. */
  registry?: Pick<AcpRegistry, 'agent' | 'cached'>
  /** Test seam: the clock of the registry's update check. */
  now?: () => number
  /** Test seam: starts a server instead of spawning `opencode serve`. */
  startServer?: (launch: OpencodeLaunch, signal: AbortSignal) => Promise<StartedServer>
  /** Test seam: how long an unused server stays up. */
  serverIdleMs?: number
  /** Test seam: how long a stop waits for OpenCode to confirm. */
  interruptWaitMs?: number
  /** Test seam: config every sealed single-request server gets (`OPENCODE_CONFIG_CONTENT`), as a loopback stub provider. */
  oneShotConfigContent?: string
}

/**
 * OpenCode's turns run on its own server API, where each session carries the permission rules of the thread's mode and
 * every ask reaches Mousse before the tool runs (`opencode/rules.ts`): Ask and Auto-accept edits hold, and so do the
 * unattended uses (delegation, workflows, schedules). A read-only subagent's session denies everything but OpenCode's
 * read-only tools and this thread's Mousse tools, in every mode (`opencode/readOnlyChild.ts`), so its child policy is
 * enforced. A steer goes into the running run (`delivery: 'steer'`, 2.6), held in the session's inbox until its loop
 * reads it; an agent's note waits for a running tool to end first.
 */
export const OPENCODE_CAPS: HarnessCaps = Object.freeze({
  humanSteerMode: 'native',
  agentNoticeDelivery: 'tool_boundary',
  interrupt: true,
  rollback: 'none',
  fork: 'portable',
  events: 'rich',
  containment: 'weak',
  mcp: true,
  childPolicy: 'enforced',
  contextUsage: 'none',
  toolControl: 'approval_only',
  botControl: 'approvals',
  autoPermissionMode: false,
  budgets: 'unsupported',
  spendLimits: 'unsupported'
})

const OPENCODE_CAPABILITIES: ProviderCapabilities = Object.freeze({
  humanSteerMode: OPENCODE_CAPS.humanSteerMode,
  agentNoticeDelivery: OPENCODE_CAPS.agentNoticeDelivery,
  interrupt: OPENCODE_CAPS.interrupt,
  rollback: OPENCODE_CAPS.rollback,
  fork: OPENCODE_CAPS.fork,
  events: OPENCODE_CAPS.events,
  containment: OPENCODE_CAPS.containment,
  mcp: OPENCODE_CAPS.mcp,
  childPolicy: OPENCODE_CAPS.childPolicy
})

/** How long a Group turn waits for the user's own OpenCode to renew a sign-in. */
const RENEWAL_WAIT_MS = 60_000

export function opencodeDriver(options: OpencodeDriverOptions = {}): HarnessDriver {
  /** What each entry's last check read that its single requests' routes depend on (`opencode/oneShot.ts`). */
  const oneShotCache = new Map<string, OpencodeOneShotCache>()
  return {
    kind: 'opencode',
    label: OPENCODE_LABEL,
    binaryNames: cliNames('opencode'),
    latestVersion: { kind: 'npm', package: OPENCODE_NPM_PACKAGE },
    // npm and Homebrew each have two OpenCodes: a copy follows the one it came from.
    packageOf: opencodePackageOf,
    // One sign-in per computer (OpenCode's own data folder): a second entry would share it.
    multiInstance: false,
    privateHome: false,
    canInstall: true,
    customModels: false,
    // Chat titles, branch names, pull request drafts and commit messages: a sealed server of their own
    // (`opencode:sealed`), from what the entry's last check read.
    oneShotRoute: (input) => opencodeOneShotRoute(input.model, oneShotCache.get(input.instanceId)),
    methodLabel: 'OpenCode’s own sign-in',
    // OpenCode's sign-in is this computer's, whichever executable runs: never Mousse's own.
    sharedSignIn: true,
    // OpenCode's events do not name the MCP server a call went to: the bearer is kept only after a turn whose tool
    // calls all completed.
    mcpTurnBinding: 'drained_turn',
    userMcp: 'native',
    // OpenCode asks about the relay's tools through its own permission flow, which Mousse answers.
    relay: { approvals: 'runtime' },
    standaloneWorkspaces: ({ stateDir }, threadId) => [threadWorkspaceFolder(stateDir, threadId)],
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: false }),
    // Read from OpenCode's own database: asking OpenCode would start its server.
    computerSignIn: async ({ env, findBinary }) => {
      if (!cliLaunch(findBinary())) return 'not_installed'
      return (await hasOpencodeSignIn(opencodeDatabasePath(env.env))) ? 'signed_in' : 'signed_out'
    },
    versionArgs: () => ['--version'],
    caps: () => ({ ...OPENCODE_CAPS }),
    nativeToolNames: (neutral) => OPENCODE_NATIVE_TOOLS[neutral] ?? [],
    // The shell is never offered to a bot: its commands run through Mousse's own runner.
    botWithheldTools: () => OPENCODE_BOT_WITHHELD,
    botSandbox: () => noCommandsBotSandbox('opencode'),
    updateCommand: opencodeUpdateCommand,
    // The package it came from, at that version; `opencode upgrade` and Homebrew are not offered an older one here.
    installVersionCommand: (owner: InstallOwner, version: string, pkg?: string) => packageVersionCommand(owner, pkg, version),
    create: (context) => createOpencodeRuntime(context, options, oneShotCache)
  }
}

/** What the runtime keeps for an entry (`<stateDir>/opencode.json`). */
interface OpencodeState {
  sessions?: Record<string, SavedOpencodeSession>
  models?: LlmModelOption[]
  modelsRefreshedAt?: string
  /** What the last check of OpenCode's providers found, and how each was connected. */
  connected?: { providers: string[]; checkedAt: string; signIns?: Record<string, OpencodeSignIn> }
  /** OpenCode's own free models, as the last model listing priced them. */
  freeModels?: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function createOpencodeRuntime(context: DriverContext, options: OpencodeDriverOptions, oneShotCache: Map<string, OpencodeOneShotCache>): DriverRuntime {
  const label = context.config.displayName ?? OPENCODE_LABEL
  const { agents, registry } = options
  const statePath = join(context.stateDir, 'opencode.json')
  let state: OpencodeState = {}
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown
    if (isRecord(parsed)) state = parsed as OpencodeState
  } catch {
    // No state yet.
  }
  const save = () => {
    mkdirSync(context.stateDir, { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(statePath, state, { mode: 0o600 })
  }
  const cacheOneShot = () => {
    oneShotCache.set(context.instanceId, { ...(state.connected?.signIns ? { signIns: state.connected.signIns } : {}), ...(state.freeModels ? { free: state.freeModels } : {}) })
  }
  cacheOneShot()
  /** The source of the version this entry installed (it may predate the registry's current one). */
  const ownSource = (): RegistrySource | undefined => {
    const ref = agents?.reference(OPENCODE_AGENT_ID, context.instanceId)
    return ref && agents ? agents.packageSource({ agentId: OPENCODE_AGENT_ID, version: ref.version }) : undefined
  }
  /** The managed copy this entry installed, when it is on disk. Another entry's copy is never picked up. */
  const installedNow = (): InstalledAgent | undefined => {
    const source = ownSource()
    return source && agents ? agents.installed(source) : undefined
  }
  let verified: { hash: string; atMs: number } | undefined
  let filesChanged: string | undefined
  /** When the registry was last asked for a managed copy's newest version. */
  let registryCheckedAt: number | undefined

  /**
   * The executable: the entry's own, else the managed copy, else the one on PATH. A managed copy starts as its install
   * record says, without the record's own arguments (`acp`): the server is `serve`.
   */
  const program = (): { command: string; args: string[]; path: string; env: Record<string, string>; managed: boolean; root?: string } | undefined => {
    if (context.config.binaryPath) {
      const resolved = resolveCommand(context.config.binaryPath, context.env)
      return resolved ? { command: resolved.command, args: resolved.args, path: resolved.path, env: {}, managed: false } : undefined
    }
    const installed = installedNow()
    if (installed && agents) {
      const agent = agents.launch(installed, context.env)
      const own = installed.receipt.launch.args.length
      const args = own && agent.args.length >= own ? agent.args.slice(0, agent.args.length - own) : agent.args
      return { command: agent.command, args, path: agent.path, env: { ...agent.env }, managed: true, root: installed.root }
    }
    const found = context.findBinary()
    const resolved = found ? cliLaunch(found) : undefined
    return resolved ? { command: resolved.command, args: resolved.args, path: resolved.path, env: {}, managed: false } : undefined
  }

  const checkManaged = async (signal?: AbortSignal, reuse = false): Promise<void> => {
    const installed = program()?.managed ? installedNow() : undefined
    if (!installed || !agents) return
    if (reuse && verified?.hash === installed.hash && Date.now() - verified.atMs < 5_000 && !filesChanged) return
    const changed = await agents.changed(installed, undefined, signal)
    if (changed) {
      if (filesChanged !== changed) {
        filesChanged = changed
        context.changed()
      }
      throw new Error(`Installed files changed since install (${changed}). Reinstall ${label} in Settings → Providers.`)
    }
    filesChanged = undefined
    verified = { hash: installed.hash, atMs: Date.now() }
  }

  /**
   * The entry's servers: the owner's threads run on one as the owner set OpenCode up; a bot's turns run on one of their
   * own (`opencode/botApprovals.ts` `OPENCODE_BOT_ENV`), which reads no config from the bot's folders or above them and
   * runs no formatter, language server or snapshot, so nothing a bot writes is ever run outside its permissions.
   */
  const makeServer = (bots: boolean, memory?: { sessions(): OpencodeSessions; ended(): boolean }): OpencodeServer => {
    const serverDir = join(context.stateDir, bots ? 'server-bots' : 'server')
    return new OpencodeServer({
      label,
      env: () => context.env,
      launch: () => {
        if (memory?.ended()) throw new Error('This turn has ended.')
        const found = program()
        if (!found) throw harnessAppError({ code: 'not_installed', message: `${label} is not installed. Install it in Settings → Providers, or set its executable.` })
        if (found.managed && (!verified || Date.now() - verified.atMs > 60_000)) throw new Error(`Mousse did not check the files of ${label} before starting it.`)
        mkdirSync(serverDir, { recursive: true, mode: 0o700 })
        // Only Mousse's own copy is kept from updating itself; the user's own OpenCode runs as they set it up.
        const env = { ...found.env, ...(context.config.env ?? {}), ...(found.managed ? OPENCODE_MANAGED_ENV : {}) }
        return {
          command: found.command,
          args: [...found.args, ...(context.config.args ?? [])],
          env: { ...(bots ? opencodeBotEnv(env, label) : env), ...(memory ? OPENCODE_MEMORY_ENV : {}) },
          cwd: serverDir,
          ...(found.root && agents ? { track: () => agents.track(found.root!) } : {})
        }
      },
      ...(options.startServer ? { start: options.startServer } : {}),
      ...(options.serverIdleMs !== undefined ? { idleMs: options.serverIdleMs } : {}),
      onEvent: (event) => (memory?.sessions() ?? (bots ? botSessions : sessions)).dispatch(event),
      onExit: () => (memory?.sessions() ?? (bots ? botSessions : sessions)).serverEnded()
    })
  }
  const server = makeServer(false)
  const botServer = makeServer(true)
  /** Both servers end (a launch, sign-in or install change, a sign-out). */
  const stopServers = () => {
    stopRenewals()
    server.stop()
    botServer.stop()
    for (const turn of unwritten) void turn.end()
  }

  /** The server's client, after the managed copy's files were checked. */
  const startedOn = async (on: OpencodeServer, signal?: AbortSignal) => {
    if (!on.running()) await checkManaged(signal, true)
    // Stopped while the files were checked: nothing is started for it.
    signal?.throwIfAborted()
    return on.client(signal)
  }
  const started = (signal?: AbortSignal) => startedOn(server, signal)

  const sessionsOn = (on: OpencodeServer, kept = true): OpencodeSessions => new OpencodeSessions({
    label,
    defaultInstanceId: context.instanceId,
    server: { running: () => on.running(), hold: () => on.hold(), client: (signal?: AbortSignal) => startedOn(on, signal) },
    ...(options.interruptWaitMs !== undefined ? { interruptWaitMs: options.interruptWaitMs } : {}),
    store: {
      saved: (threadId) => (kept ? state.sessions?.[threadId] : undefined),
      setSaved: (threadId, saved) => {
        if (!kept) return
        if (saved) state.sessions = { ...state.sessions, [threadId]: saved }
        else if (state.sessions) {
          const { [threadId]: _dropped, ...rest } = state.sessions
          state.sessions = rest
        }
        save()
      },
      models: () => state.models ?? [],
      setModels: (models, free) => {
        state.models = models
        state.freeModels = free
        state.modelsRefreshedAt = new Date().toISOString()
        save()
        cacheOneShot()
      }
    }
  })
  const sessions = sessionsOn(server)
  const botSessions = sessionsOn(botServer)

  /** Turns of which nothing may stay on disk, each on a server of its own (`unwrittenChat`). */
  const unwritten = new Set<{ sessions: OpencodeSessions; end(): Promise<void> }>()

  /**
   * A bot's turn in a chat Group (`TurnInput.unwritten`): on a server of its own that keeps OpenCode's database in memory
   * and ends with the turn. The user's sign-in for the model is handed to it (`handSignIn`).
   */
  const unwrittenChat = async (input: AcpChatInput): Promise<string> => {
    let own!: OpencodeSessions
    const stopping = new AbortController()
    const server = makeServer(true, { sessions: () => own, ended: () => stopping.signal.aborted })
    own = sessionsOn(server, false)
    const signal = input.signal ? AbortSignal.any([input.signal, stopping.signal]) : stopping.signal
    const release = server.hold()
    /** Every way this server ends goes through here, and nothing starts it again after. */
    const turn = {
      sessions: own,
      end: (): Promise<void> => {
        stopping.abort(new Error('This turn has ended.'))
        return server.stopped()
      }
    }
    unwritten.add(turn)
    const provider = input.model.split('/')[0]!
    let newer: ReturnType<typeof setTimeout> | undefined
    const hand = async (client: OpencodeClient, before?: HandedSignIn): Promise<void> => {
      const handed = await handSignIn(client, theirDatabase(), provider, (row) => renewed(input.model, row, signal), signal, before)
      // One that could not be renewed is not asked for again and again: the turn goes on while the provider lets it.
      if (handed?.until === undefined || handed.until <= Date.now() || signal.aborted) return
      // A long turn gets a newer one before this one ends.
      const wait = Math.min(handed.until - Date.now(), 2 ** 31 - 1)
      newer = setTimeout(() => {
        void hand(client, handed).catch((error: unknown) => {
          if (!signal.aborted) console.warn(`[opencode] a Group turn could not get a newer sign-in to ${provider}.`, { instanceId: context.instanceId, error: error instanceof Error ? error.message : String(error) })
        })
      }, wait)
      newer.unref?.()
    }
    try {
      const client = await startedOn(server, signal)
      signal.throwIfAborted()
      // No sign-in is renewed for a turn that OpenCode's plugins keep from running (`chat` says so).
      if (!await own.pluginsBlocking(client, input.cwd, signal)) await hand(client)
      signal.throwIfAborted()
      const text = await own.chat({ ...input, signal })
      // Ended under it, not by its own Stop: what it has is no answer.
      if (stopping.signal.aborted && !input.signal?.aborted) throw new Error(`${label}'s server was stopped while the bot answered.`)
      return text
    } finally {
      release()
      await turn.end()
      clearTimeout(newer)
      unwritten.delete(turn)
    }
  }

  /**
   * The user's own OpenCode renewing a sign-in now, by the sign-in's row. Turns that need it wait for the same one;
   * once none waits any more, or the servers end, it is given up.
   */
  const renewing = new Map<string, { done: Promise<void>; waiting: number; stop: AbortController }>()
  const theirDatabase = () => opencodeDatabasePath({ ...context.env.env, ...(context.config.env ?? {}) })
  const renewed = async (model: string, row: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted()
    const provider = model.split('/')[0]!
    let renewal = renewing.get(row)
    if (!renewal) {
      const stop = new AbortController()
      const work = async (): Promise<void> => {
        const until = AbortSignal.any([stop.signal, AbortSignal.timeout(RENEWAL_WAIT_MS)])
        const release = server.hold()
        try {
          const client = await started(until)
          // Read once the server is there: the user may have changed accounts, and it renews the one it uses.
          if (await usesSignIn(theirDatabase(), provider, row)) await askForRenewal(client, model, standaloneWorkspace('sign-in'), until)
        } catch (error) {
          if (!stop.signal.aborted) console.warn(`[opencode] ${label} was asked to renew its sign-in to ${provider}, and the request failed.`, { instanceId: context.instanceId, error: error instanceof Error ? error.message : String(error) })
        } finally {
          release()
        }
      }
      const made = { done: work().finally(() => { if (renewing.get(row) === made) renewing.delete(row) }), waiting: 0, stop }
      renewing.set(row, made)
      renewal = made
    }
    renewal.waiting += 1
    try {
      await raceAbort(renewal.done, signal)
    } finally {
      renewal.waiting -= 1
      if (!renewal.waiting) {
        renewal.stop.abort(new Error('Nobody waits for it any more.'))
        if (renewing.get(row) === renewal) renewing.delete(row)
      }
    }
  }
  const stopRenewals = (): void => {
    for (const { stop } of renewing.values()) stop.abort(new Error(`${label}'s servers end.`))
    renewing.clear()
  }

  /** Which of OpenCode's providers have a connection (a sign-in or a key), read from the server. */
  const readConnections = async (signal?: AbortSignal): Promise<string[]> => {
    const client = await started(signal)
    const data = await client.data('GET', '/api/integration', { signal: signal ?? AbortSignal.timeout(15_000) })
    const providers = (Array.isArray(data) ? data : []).filter(isRecord)
      .filter((integration) => Array.isArray(integration.connections) && integration.connections.length > 0)
      .map((integration) => String(integration.id ?? integration.name ?? ''))
      .filter(Boolean)
    state.connected = { providers, checkedAt: new Date().toISOString(), signIns: opencodeSignIns(data) }
    save()
    cacheOneShot()
    return providers
  }

  const reading = (): AuthReading => {
    if (context.signedOut()) return { state: 'signed_out', methodLabel: 'OpenCode’s own sign-in', message: `Signed out of ${label} in Mousse.`, signInCommand: 'opencode auth login', canSignIn: true }
    if (!state.connected) return { state: 'unknown', methodLabel: 'OpenCode’s own sign-in', message: 'Check again to see which providers OpenCode can use.', signInCommand: 'opencode auth login' }
    if (!state.connected.providers.length)
      return { state: 'not_required', methodLabel: 'OpenCode’s free models', message: 'Only OpenCode’s free models. Add providers with `opencode auth login`.', signInCommand: 'opencode auth login' }
    return { state: 'signed_in', methodLabel: state.connected.providers.slice(0, 3).join(' · ') }
  }

  const standaloneWorkspace = (threadId: string): string => ensureThreadWorkspace(threadWorkspaceFolder(context.stateDir, threadId))

  const client: AcpTurnClient = {
    // A bot's turn runs on the bots' server; both share the entry's saved sessions, one per thread.
    chat: (input) => (input.unwritten ? unwrittenChat(input) : (input.botAuthority ? botSessions : sessions).chat(input)),
    commitConversation: (threadId, headEntryId) => {
      sessions.commitConversation(threadId, headEntryId)
      botSessions.commitConversation(threadId, headEntryId)
    },
    commitInterrupted: (threadId, headEntryId) => {
      sessions.commitInterrupted(threadId, headEntryId)
      botSessions.commitInterrupted(threadId, headEntryId)
    },
    standaloneWorkspace,
    configured: () => runtime.configured(),
    interrupt: async (sessionId) => {
      for (const on of [...[...unwritten].map((turn) => turn.sessions), botSessions]) if ((await on.interrupt(sessionId)) === 'interrupted') return 'interrupted'
      return sessions.interrupt(sessionId)
    }
  }
  const adapter = new AcpAdapter(() => client, { driver: 'opencode', label, capabilities: OPENCODE_CAPABILITIES })

  const managed = (): ManagedInstall | undefined => {
    const installed = installedNow()
    if (!installed || !agents) return undefined
    const advisory = agents.advisory(installed)
    return {
      path: join(installed.root, DIST_DIR, ...installed.receipt.launch.cmd.split('/')),
      version: installed.receipt.version,
      bytes: installed.receipt.bytes,
      checksum: installed.receipt.checksum,
      receiptHash: installed.hash,
      ...(filesChanged ? { broken: filesChanged } : {}),
      ...(advisory ? { advisory } : {})
    }
  }

  const runtime: DriverRuntime = {
    adapter,
    /**
     * `opencode:sealed` (`opencode/oneShot.ts`): the runner's request on a fresh OpenCode server in a place of its own,
     * never the entry's server, ended and removed with the request.
     */
    oneShotTransport: (spec) => {
      const transport = sealedOpencodeTransport({
        label,
        instanceId: context.instanceId,
        profileHome: context.profileHome,
        program: () => {
          const found = program()
          if (!found) throw harnessAppError({ code: 'not_installed', message: `${label} is not installed. Install it in Settings → Providers, or set its executable.`, instanceId: context.instanceId })
          // Only Mousse's own copy is kept from updating itself (the sealed launch also keeps every copy from it).
          return { command: found.command, args: found.args, path: found.path, env: found.env }
        },
        beforeLaunch: async (signal) => {
          const found = program()
          if (!found?.managed) return
          await checkManaged(signal, true)
          const root = found.root
          return root && agents ? agents.track(root) : undefined
        },
        baseEnv: context.env.env,
        ...(context.config.env ? { entryEnv: context.config.env } : {}),
        ...(context.env.enforced ? { enforcedEnv: context.env.enforced } : {}),
        models: () => state.models ?? [],
        cache: () => oneShotCache.get(context.instanceId),
        database: () => opencodeDatabasePath({ ...context.env.env, ...(context.config.env ?? {}) }),
        ...(options.oneShotConfigContent !== undefined ? { configContent: options.oneShotConfigContent } : {})
      }, spec)
      return {
        send: async (wire, events, signal) => {
          if (context.signedOut()) throw harnessAppError({ code: 'signed_out', message: `Sign in to ${label} in Settings → Providers.`, instanceId: context.instanceId })
          return transport.send(wire, events, signal)
        }
      }
    },
    // A broken managed copy stops only itself.
    configured: () => !managed()?.broken && Boolean(program()),
    llmProvider: () => (runtime.configured() ? { id: context.instanceId, label, models: runtime.models() } : undefined),
    models: () => state.models ?? [],
    modelsRefreshedAt: () => (state.models?.length ? state.modelsRefreshedAt : undefined),
    refreshModels: async (cwd) => {
      await sessions.refreshModels(await started(), cwd)
      context.changed()
    },
    // Recheck asks the server which providers are connected; the periodic checks read what was found.
    auth: async ({ force, signal }) => {
      if (force && !context.signedOut() && program()) await readConnections(signal).catch(() => undefined)
      return reading()
    },
    signIn: async (session) => {
      try {
        await readConnections(session.abort.signal)
        return { success: true, sessionId: session.sessionId }
      } catch (error) {
        return { success: false, sessionId: session.sessionId, error: session.abort.signal.aborted ? 'Login cancelled' : error instanceof Error ? error.message : String(error) }
      }
    },
    // OpenCode's sign-in is this computer's, shared with the user's terminal: Mousse never signs it out.
    // The gateway keeps the flag (`signedOutInMousse`); the server ends so nothing runs on.
    signOut: async () => {
      stopServers()
    },
    handshake: async (signal) => {
      await readConnections(signal)
      await sessions.refreshModels(await started(signal))
    },
    launchChanged: () => stopServers(),
    credentialsChanged: async () => stopServers(),
    forgetConversation: (threadId) => {
      sessions.forgetConversation(threadId)
      botSessions.forgetConversation(threadId)
      void sessions.detachMcp(threadId).catch(() => undefined)
      void botSessions.detachMcp(threadId).catch(() => undefined)
    },
    terminate: (ref) => {
      void sessions.interrupt(ref.sessionId).catch(() => undefined)
      void botSessions.interrupt(ref.sessionId).catch(() => undefined)
      for (const turn of unwritten) void turn.sessions.interrupt(ref.sessionId).catch(() => undefined)
    },
    stop: async () => {
      stopRenewals()
      await Promise.all([server.stopped(), botServer.stopped(), ...[...unwritten].map((turn) => turn.end())])
    },
    ...(agents && registry ? {
      install: async (onProgress) => {
        onProgress({ message: `Checking the ACP registry for ${label}…` })
        const agent = await registry.agent(OPENCODE_AGENT_ID)
        if (!agent) throw new Error(`The ACP registry no longer lists ${label}.`)
        await agents.install({
          instanceId: context.instanceId,
          source: agents.packageSource({ agentId: OPENCODE_AGENT_ID, version: agent.version }),
          env: context.env,
          label,
          onProgress
        })
        filesChanged = undefined
        stopServers()
      },
      keptInstall: () => {
        const version = agents.kept(OPENCODE_AGENT_ID, context.instanceId)?.receipt.version
        return version ? { version } : undefined
      },
      restoreInstall: async (onProgress) => {
        onProgress({ message: `Rolling back ${label}…` })
        await agents.restore({ instanceId: context.instanceId, agentId: OPENCODE_AGENT_ID, label })
        filesChanged = undefined
        stopServers()
      },
      managedLatestVersion: () => registry.cached().find((agent) => agent.id === OPENCODE_AGENT_ID)?.version,
      refreshManagedLatest: async () => {
        // Asked at most once per `LATEST_TTL_MS`, like the package registries; a failure waits as long.
        const now = options.now?.() ?? Date.now()
        if (registryCheckedAt !== undefined && now - registryCheckedAt < LATEST_TTL_MS) return false
        registryCheckedAt = now
        const before = registry.cached().find((agent) => agent.id === OPENCODE_AGENT_ID)?.version
        const after = (await registry.agent(OPENCODE_AGENT_ID).catch(() => undefined))?.version
        return Boolean(after) && after !== before
      },
      cancelInstall: () => agents.cancel(context.instanceId),
      installState: () => ({ installing: agents.installing(context.instanceId) }),
      managed,
      verifyInstall: async (signal) => {
        try {
          await checkManaged(signal)
        } catch {
          // Shown through `managed().broken`.
        }
      },
      removeInstall: async ({ force }) => {
        const source = ownSource()
        if (!source) return { removed: true, bytes: 0 }
        const result = await agents.removeInstall({ instanceId: context.instanceId, source, force })
        if (result.removed) {
          filesChanged = undefined
          verified = undefined
          // Nothing keeps running from the deleted files; the next chat starts whatever is found now.
          stopServers()
        }
        return result
      },
      release: async () => {
        const source = ownSource()
        if (source) await agents.release(context.instanceId, source)
      }
    } : {})
  }
  return runtime
}
