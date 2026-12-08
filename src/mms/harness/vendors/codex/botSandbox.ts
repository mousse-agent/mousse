import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { botSandboxOsName, type BotSandboxGivenNetwork, type BotSandboxUnavailable } from '../../../../shared/bots/personal/sandbox'
import type { BotSandboxSupport } from '../../../bots/sandbox/BotSandboxResolver'
import { linuxStartFailure, runProbe } from '../../../bots/sandbox/probe'
import type { CliLaunch } from '../../cliConfig'
import { CODEX_BOT_DENIED, CODEX_BOT_PROFILE, CODEX_MACOS_DENIED, codexBotProfile, codexRulesUnavailable } from './childPolicy'

/**
 * How Codex holds a bot's commands on this computer, for the bot sandbox resolver (docs/plans/bot-sandbox-setting.md,
 * `HarnessDriver.botSandbox`): Mousse's permission profile on Linux and macOS (Codex's own bubblewrap, shipped in its
 * package, and Seatbelt), the `workspaceWrite` sandbox on Windows, which reads every file. The network follows the
 * owner's setting on all three, except that Codex's ordinary Windows sandbox only points a command's proxy variables at
 * nowhere, which a command can ignore: blocking the network there needs Codex's elevated Windows sandbox.
 */

const PROVIDER = 'Codex'

/** The Codex a provider entry runs, as a probe starts it (`CodexProviderService.botSandboxProgram`). */
export interface CodexSandboxProgram {
  launch: CliLaunch
  /** The environment its app-server gets: the command's own, with `CODEX_HOME` resolved. */
  env: NodeJS.ProcessEnv
  /**
   * The arguments its app-server starts with after `app-server` (`CodexProviderService.appServerArgs`, the one list the
   * launch uses too): their config overrides decide the sandbox as much as `config.toml` does, so the probe reads them.
   */
  args: readonly string[]
  /** The folder of the Codex package (`codexPackageOf`), which its sandbox runs Codex's own executable from again. */
  codexPackage?: string
  /**
   * The owner's Codex command rules files a thread of the bot working in `folder` (`BotSandboxBot.folder`) would load now
   * (`codexRulesFiles`), read at each resolve: while there is one, a held command could run outside the sandbox
   * (`codexRulesUnavailable`).
   */
  rules?: (folder?: string) => readonly string[]
}

/** How long a Codex sandbox probe may take: Codex loads its config first, and Windows sets up its sandbox's folders. */
export const CODEX_SANDBOX_PROBE_TIMEOUT_MS = 15_000

/**
 * The resolver's adapter for a Codex entry: probes start a harmless command through the entry's own Codex
 * (`codex sandbox`, in Codex 0.162.1 on all three systems), its environment and a profile like a bot's, in a folder of
 * its own that is removed afterwards. `program` undefined: Codex can't be found for the entry, so nothing can start.
 */
export function codexBotSandboxSupport(input: {
  platform: NodeJS.Platform
  program: CodexSandboxProgram | undefined
  run?: typeof runProbe
  /** The text of `<CODEX_HOME>/config.toml` (tests). */
  readConfig?: (path: string) => string | undefined
}): BotSandboxSupport {
  const { platform, program } = input
  const run = input.run ?? runProbe
  const windows = platform === 'win32'
  return {
    runtime: 'codex',
    // Codex's own sandbox switches the network on or off: there is no proxy route to give the public web only.
    networks: { gives: ['blocked', 'direct'], open: 'direct' },
    key: program ? [platform, program.launch.command, ...program.launch.args, program.env.PATH ?? program.env.Path ?? '', program.env.CODEX_HOME ?? '', ...codexConfigOverrideArgs(program.args)].join('\u0000') : `${platform}\u0000none`,
    ...(windows ? { readsAll: true } : {}),
    unsupported: (_network, bot) => {
      if (platform !== 'linux' && platform !== 'darwin' && !windows) return { reason: 'unsupported_os', provider: PROVIDER, os: botSandboxOsName(platform), repair: 'none' }
      if (!program) return { reason: 'start_failed', provider: PROVIDER, detail: "Mousse couldn't find Codex for this provider entry.", repair: 'none' }
      // Windows: Mousse runs Codex's `workspaceWrite` sandbox there, which denies nothing, so Codex would run a command
      // that failed in it again outside it, without asking (`CODEX_BOT_DENIED`): it can't hold a bot's commands.
      if (windows) return { reason: 'unsandboxed_retry', provider: PROVIDER, os: botSandboxOsName(platform), repair: 'none' }
      const rules = program.rules?.(bot?.folder) ?? []
      return rules.length ? codexRulesUnavailable(rules) : undefined
    },
    probe: async (network) => {
      if (!program) return { reason: 'start_failed', provider: PROVIDER, detail: "Mousse couldn't find Codex for this provider entry.", repair: 'none' }
      if (windows && network.kind === 'blocked' && codexWindowsSandboxMode(program.env, program.args, input.readConfig) !== 'elevated')
        return { reason: 'network_mode', provider: PROVIDER, network: 'blocked', repair: 'none' }
      let dir: string | undefined
      try {
        dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mousse-codex-sandbox-')))
        const result = await run(program.launch.command, [...program.launch.args, ...codexSandboxProbeArgs({ platform, dir, network, codexPackage: program.codexPackage, overrides: codexConfigOverrideArgs(program.args) })], program.env, CODEX_SANDBOX_PROBE_TIMEOUT_MS)
        if (result.code === 0) return undefined
        return platform === 'linux' ? linuxStartFailure(result.output, PROVIDER) : { reason: 'start_failed', provider: PROVIDER, repair: 'none', ...(result.output.trim() ? { detail: result.output.trim().slice(-600) } : {}) }
      } catch (error) {
        return { reason: 'start_failed', provider: PROVIDER, repair: 'none', detail: error instanceof Error ? error.message : String(error) }
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
      }
    },
    // Linux and macOS: the system's folders and the bot's; Windows: every file the account can read. Writes: the bot's.
    reach: (network) => ({ reads: windows ? 3 : 0, writes: 0, network: network.kind !== 'blocked' })
  }
}

/**
 * `codex sandbox` running a harmless command under a profile like a bot's (`CODEX_BOT_PROFILE`), in `dir`: on Linux and
 * macOS reading Codex's `:minimal` and its package, writing `dir`; on Windows reading every file (as the
 * `workspaceWrite` sandbox does) and writing `dir`. The network as the owner set it. `overrides`: the app-server's own config
 * overrides (`codexConfigOverrideArgs`), before the profile's, so the probe loads the config a bot's commands run under.
 */
export function codexSandboxProbeArgs(input: { platform: NodeJS.Platform; dir: string; network: BotSandboxGivenNetwork; codexPackage?: string; overrides?: readonly string[] }): string[] {
  const windows = input.platform === 'win32'
  const profile = codexBotProfile(
    { base: windows ? ':root' : ':minimal', readable: !windows && input.codexPackage ? [input.codexPackage] : [], closed: windows ? [] : [...CODEX_BOT_DENIED, ...(input.platform === 'darwin' ? CODEX_MACOS_DENIED : [])] },
    [input.dir],
    input.network.kind === 'direct'
  )
  const command = windows ? ['cmd.exe', '/d', '/c', 'exit 0'] : ['true']
  return ['sandbox', ...(input.overrides ?? []), '-P', CODEX_BOT_PROFILE, '-c', `permissions.${CODEX_BOT_PROFILE}=${inlineToml(profile)}`, '-C', input.dir, '--', ...command]
}

/** A value as TOML on one line (a `-c` override): tables inline, strings quoted as JSON writes them, which TOML reads. */
function inlineToml(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(inlineToml).join(', ')}]`
  return `{${Object.entries(value as Record<string, unknown>).map(([key, entry]) => `${JSON.stringify(key)} = ${inlineToml(entry)}`).join(', ')}}`
}

/**
 * The config overrides among an app-server's arguments (`CodexSandboxProgram.args`) as `-c key=value` pairs, in the
 * order Codex applies them (a later one wins): every `-c` and `--config` in each of their forms, in order, then each
 * `--enable`, then each `--disable`, as the `features.<name>` they stand for. Codex 0.162.1 folds its feature toggles
 * in after all `-c` overrides, wherever they stand (`cli/src/main.rs`, `FeatureToggles::to_overrides`), so
 * `--enable x -c features.x=false` leaves `x` on. Everything else (`--listen`, a flag of a later Codex) is left out:
 * `codex sandbox` takes only these.
 */
export function codexConfigOverrideArgs(args: readonly string[]): string[] {
  const overrides: string[] = []
  const enabled: string[] = []
  const disabled: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    const next = (): string | undefined => args[++index]
    const value = arg === '-c' || arg === '--config' ? next() : arg.startsWith('--config=') ? arg.slice('--config='.length) : /^-c[^-]/.test(arg) ? arg.slice(2) : undefined
    if (value !== undefined) {
      if (value.includes('=')) overrides.push('-c', value)
      continue
    }
    const toggle = /^--(enable|disable)(?:=(.*))?$/.exec(arg)
    if (!toggle) continue
    const feature = toggle[2] ?? next()
    if (feature) (toggle[1] === 'enable' ? enabled : disabled).push('-c', `features.${feature}=${toggle[1] === 'enable'}`)
  }
  return [...overrides, ...enabled, ...disabled]
}

/**
 * Which Windows sandbox the entry's Codex runs commands in: from its `config.toml`, then each of the app-server's own
 * config overrides (`args`, read as Codex reads a `-c`: the value as TOML, else as a string; a later one wins), the
 * same list its launch passes. `windows.sandbox`, or the older `features.elevated_windows_sandbox`: `elevated` (its own
 * offline account and firewall rules, set up once by the owner), else the ordinary one, whose network block is only
 * proxy variables.
 */
export function codexWindowsSandboxMode(env: NodeJS.ProcessEnv, args: readonly string[] = [], read: (path: string) => string | undefined = readText): 'elevated' | 'unelevated' {
  const home = env.CODEX_HOME || join(homedir(), '.codex')
  const text = read(join(home, 'config.toml'))
  let config: Record<string, unknown> = {}
  try {
    if (text) config = parse(text) as Record<string, unknown>
  } catch {
    // A config.toml Codex can't read doesn't start: nothing here counts as elevated, whatever the overrides say.
    return 'unelevated'
  }
  const overrides = codexConfigOverrideArgs(args)
  for (let index = 1; index < overrides.length; index += 2) {
    const pair = overrides[index]!
    const at = pair.indexOf('=')
    setPath(config, pair.slice(0, at).trim().split('.'), tomlOrString(pair.slice(at + 1)))
  }
  const windows = config.windows as { sandbox?: unknown } | undefined
  const mode = windows && typeof windows === 'object' ? windows.sandbox : undefined
  if (mode !== undefined) return mode === 'elevated' ? 'elevated' : 'unelevated'
  const features = config.features as Record<string, unknown> | undefined
  return features && typeof features === 'object' && features.elevated_windows_sandbox === true ? 'elevated' : 'unelevated'
}

/** A `-c` value as Codex reads it: TOML, else the text itself. */
function tomlOrString(raw: string): unknown {
  try {
    return (parse(`value = ${raw}`) as { value: unknown }).value
  } catch {
    return raw
  }
}

/** Sets `path` in `table`, making each table on the way (a value that isn't one is replaced, as an override does). */
function setPath(table: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let at = table
  for (const key of path.slice(0, -1)) {
    const inner = at[key]
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) at[key] = {}
    at = at[key] as Record<string, unknown>
  }
  at[path[path.length - 1]!] = value
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Words Codex 0.162.1 and the sandboxes it starts print when the sandbox itself didn't start, never a command's own
 * failure:
 * - Linux: any `bwrap:` error (bubblewrap runs Codex's own helper first, so a missing command never reaches it),
 *   the panics of Codex's helper (`codex-rs/linux-sandbox`) and its WSL 1 refusal (`codex-rs/sandboxing/src/bwrap.rs`);
 * - macOS: any `sandbox-exec:` error (a refused profile, or a nested sandbox);
 * - Windows: Codex's Windows sandbox runner failing to create its token or process.
 */
const START_FAILURE: Readonly<Record<'linux' | 'darwin' | 'win32', RegExp>> = {
  linux: /^bwrap: |error applying (legacy )?Linux sandbox restrictions|failed to (exec|open) (bundled|system) bubblewrap|failed to fork for bubblewrap|error building bubblewrap command|failed to verify Linux sandbox capabilities|Linux sandbox retained effective or permitted capabilities|requires bubblewrap to isolate|bubblewrap, which is not supported on WSL1/m,
  darwin: /^sandbox-exec: /m,
  win32: /windows sandbox failed|CreateProcessAsUserW failed|CreateRestrictedToken failed|requires the elevated Windows sandbox/i
}

/** Why a bot's command shows Codex's sandbox failed to start (`output`: what the command printed); undefined otherwise. */
export function codexSandboxStartFailure(output: string, platform: NodeJS.Platform): BotSandboxUnavailable | undefined {
  const words = platform === 'linux' || platform === 'darwin' || platform === 'win32' ? START_FAILURE[platform] : undefined
  if (!words?.test(output)) return undefined
  if (platform === 'linux') return linuxStartFailure(output, PROVIDER)
  return { reason: 'start_failed', provider: PROVIDER, repair: 'none', detail: output.trim().slice(-600) }
}
