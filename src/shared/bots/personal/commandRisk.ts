/**
 * Which of a bot's commands need its owner's OK (docs/bots.md, "Run commands"). A bot with "Run commands" runs ordinary
 * commands at once; a destructive one waits for the owner. This file is the one place that decides it: `COMMAND_RULES`
 * is the ordered rule table, each rule's matcher beside it, and `classifyCommand` reads a command against it. Pure and
 * synchronous: it reads no file, so a symbolic link inside a bot's folder that leads out of it is not seen.
 *
 * It reads a command the way a shell would split it: segments joined by `;`, `&&`, `||`, `|`, `&` and new lines, words
 * with their quotes, and the text of `sh -c`, `cmd /c`, `powershell -Command`, `$( … )` and backticks, read in turn.
 * What it can't see into (an encoded command, `eval` of a variable, text piped into a shell) is destructive.
 */

export type CommandPlatform = 'win32' | 'darwin' | 'linux'

export interface CommandContext {
  /** The folder the command starts in. Absent: unknown, so a relative path can't be placed inside the bot's folders. */
  cwd?: string
  platform: CommandPlatform
  /** The bot's own folders (its files folder and its scratch folder): changes inside them are ordinary. */
  botFolders: readonly string[]
  /** The owner's home folder, to read `~/…`. Absent: a `~` path is unknown. */
  home?: string
}

export type CommandRuleId =
  | 'hidden'
  | 'elevation'
  | 'system'
  | 'delete_outside'
  | 'move_outside'
  | 'overwrite_outside'
  | 'git_history'
  | 'uninstall'
  | 'kill'

export type CommandRisk =
  | { risk: 'ordinary' }
  | { risk: 'destructive'; rule: CommandRuleId; reason: string; segment: string }

/** One word of a command, its quotes removed. */
interface Word {
  /** The word as the command runs it, quotes removed. */
  text: string
  /** It holds a variable or a substitution: its value is not known here. */
  dynamic: boolean
  /** It holds an unquoted glob or brace pattern. */
  glob: boolean
  /** It starts with an unquoted `~`. */
  tilde: boolean
}

interface Redirect { append: boolean; target: Word }

interface Segment {
  words: Word[]
  redirects: Redirect[]
  /** Its standard input is the output of the segment before it (`a | b`). */
  piped: boolean
  /** The command text of the segment, as written. */
  raw: string
  /** The text of every `$( … )`, backtick and `<( … )` in it, read as commands of their own. */
  subs: string[]
}

/** One segment as a rule reads it: its command's name (lower case, no folder, no `.exe`) and its arguments. */
export interface CommandCall {
  name: string
  args: readonly Word[]
  redirects: readonly Redirect[]
  piped: boolean
  /** Where it runs, as an absolute path; undefined when not known. */
  cwd: string | undefined
  /**
   * Where the shell that runs the segment is: its redirects are opened there, before a wrapper (`env -C`) moves the
   * command. Absent: `cwd`.
   */
  shellCwd?: string | undefined
}

export interface CommandRule {
  id: CommandRuleId
  /** What the rule covers, in a few words (docs and the PR read these). */
  title: string
  /** Why it waits for the owner. */
  why: string
  /** Why this call is destructive under the rule, or undefined. */
  match(call: CommandCall, ctx: CommandContext): string | undefined
}

const MAX_DEPTH = 8

// ---------------------------------------------------------------------------------------------------------------------
// The rules, in the order they are read.
// ---------------------------------------------------------------------------------------------------------------------

export const COMMAND_RULES: readonly CommandRule[] = [
  {
    id: 'hidden',
    title: 'Commands it can’t read',
    why: 'An encoded command, `eval` of a variable or text piped into a shell could do anything.',
    match: matchHidden
  },
  {
    id: 'elevation',
    title: 'Running as administrator',
    why: 'sudo, su, doas, runas and Start-Process -Verb RunAs act beyond the owner’s own account.',
    match: matchElevation
  },
  {
    id: 'system',
    title: 'System settings, disks, services and power',
    why: 'Registry, boot, disks, services, scheduled tasks, firewall and shutdown change the whole computer.',
    match: matchSystem
  },
  {
    id: 'delete_outside',
    title: 'Deleting outside its folders',
    why: 'Deleted files outside the bot’s own folders may be the owner’s work.',
    match: matchDelete
  },
  {
    id: 'move_outside',
    title: 'Moving files outside its folders',
    why: 'Moving or renaming the owner’s files can lose them or break what uses them.',
    match: matchMove
  },
  {
    id: 'overwrite_outside',
    title: 'Overwriting files outside its folders',
    why: 'A `>` redirect, a copy or a write onto the owner’s files replaces what was there.',
    match: matchOverwrite
  },
  {
    id: 'git_history',
    title: 'Rewriting Git history outside its folders',
    why: 'A force push, a hard reset or a deleted branch can lose the owner’s commits.',
    match: matchGit
  },
  {
    id: 'uninstall',
    title: 'Uninstalling software',
    why: 'Removing programs or global packages changes what the owner’s computer can run.',
    match: matchUninstall
  },
  {
    id: 'kill',
    title: 'Stopping processes',
    why: 'Killed processes may be the owner’s work.',
    match: matchKill
  }
]

/**
 * Whether `command` is ordinary or destructive for a bot, and under which rule. Never throws: a command it can't read
 * is destructive.
 */
export function classifyCommand(command: string, ctx: CommandContext): CommandRisk {
  try {
    return classifyScript(command, ctx, { cwd: ctx.cwd === undefined ? undefined : absolute(ctx.cwd, ctx, undefined) }, 0)
  } catch {
    return { risk: 'destructive', rule: 'hidden', reason: 'Mousse could not read this command.', segment: command.slice(0, 200) }
  }
}

/** The rule by its id. */
export function commandRule(id: CommandRuleId): CommandRule {
  return COMMAND_RULES.find((rule) => rule.id === id)!
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a script: segments, wrappers and nested shells.
// ---------------------------------------------------------------------------------------------------------------------

interface CwdState { cwd: string | undefined }

function classifyScript(script: string, ctx: CommandContext, state: CwdState, depth: number): CommandRisk {
  if (depth > MAX_DEPTH) return destructive('hidden', 'Its commands are nested too deeply to read.', script)
  for (const segment of lex(script, ctx.platform)) {
    const found = classifySegment(segment, ctx, state, depth)
    if (found.risk === 'destructive') return found
  }
  return { risk: 'ordinary' }
}

function destructive(rule: CommandRuleId, reason: string, segment: string): CommandRisk {
  return { risk: 'destructive', rule, reason, segment: segment.trim().slice(0, 500) }
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh'])
const POWERSHELLS = new Set(['powershell', 'pwsh', 'powershell_ise'])
const INTERPRETERS = new Set(['python', 'python3', 'python2', 'py', 'node', 'perl', 'ruby', 'php', 'lua', 'deno', 'bun'])
const EVALS = new Set(['eval', 'iex', 'invoke-expression'])
/** A .NET call from PowerShell that deletes, moves or writes files, changes the registry or the environment, or kills. */
const DOTNET_CHANGE = /\[(System\.)?(IO\.)?(File|Directory|FileSystem)\]::(Delete|Move|Replace|Write\w*|Copy|Append\w*)|\[(Microsoft\.Win32\.)?Registry(Key)?\]|\[(System\.)?Environment\]::SetEnvironmentVariable|\.Kill\(\)/i
const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'])

function classifySegment(segment: Segment, ctx: CommandContext, state: CwdState, depth: number): CommandRisk {
  // What it substitutes runs first, from the same folder.
  for (const sub of segment.subs) {
    const found = classifyScript(sub, ctx, { cwd: state.cwd }, depth + 1)
    if (found.risk === 'destructive') return found
  }
  if (DOTNET_CHANGE.test(segment.raw)) return destructive('hidden', 'It calls .NET to change files, the registry or processes directly.', segment.raw)
  const unwrapped = unwrap(segment.words, ctx, state.cwd)
  // No command word (`> file`, or only assignments): its redirects still write.
  if (!unwrapped) return checkCall({ name: '', args: [], redirects: segment.redirects, piped: segment.piped, cwd: state.cwd }, ctx, segment.raw)
  const { words, stdinArgs } = unwrapped
  const first = words[0]
  if (first.dynamic) return destructive('hidden', 'It runs a command named by a variable.', segment.raw)
  const name = commandName(first.text)
  const args = stdinArgs ? [...words.slice(1), { text: '', dynamic: true, glob: false, tilde: false }] : words.slice(1)

  // A shell, PowerShell or cmd given a script: the script is read as commands of its own.
  const nested = nestedScript(name, args, segment.piped)
  if (nested) {
    if ('hidden' in nested) return destructive('hidden', nested.hidden, segment.raw)
    const inner = classifyScript(nested.script, nested.platform ? { ...ctx, platform: nested.platform, botFolders: [], cwd: undefined } : ctx,
      nested.platform ? { cwd: undefined } : { cwd: unwrapped.cwd }, depth + 1)
    if (inner.risk === 'destructive') return inner
  }
  if (EVALS.has(name)) {
    if (!args.length && segment.piped) return destructive('hidden', 'It runs text piped into it.', segment.raw)
    if (args.some((arg) => arg.dynamic)) return destructive('hidden', `It runs text from a variable (${first.text}).`, segment.raw)
    const inner = classifyScript(args.map((arg) => arg.text).join(' '), ctx, { cwd: unwrapped.cwd }, depth + 1)
    if (inner.risk === 'destructive') return inner
  }

  // A wrapper's folder (`env -C`) holds for the command it runs, not for the commands after it.
  const call: CommandCall = { name, args, redirects: segment.redirects, piped: segment.piped, cwd: unwrapped.cwd, shellCwd: state.cwd }
  const found = checkCall(call, ctx, segment.raw)
  if (found.risk === 'destructive') return found
  // `find … -exec <command> {} ;`: the command it runs, on what it finds.
  if (name === 'find') {
    const inner = findExec(args, ctx, call.cwd)
    if (inner) {
      const risk = classifySegment({ words: inner, redirects: [], piped: false, raw: segment.raw, subs: [] }, ctx, { cwd: call.cwd }, depth + 1)
      if (risk.risk === 'destructive') return risk
    }
  }
  if (CD.has(name)) state.cwd = cdTarget(args, ctx, state.cwd)
  return { risk: 'ordinary' }
}

/** `call` against the rules, in order. */
function checkCall(call: CommandCall, ctx: CommandContext, raw: string): CommandRisk {
  for (const rule of COMMAND_RULES) {
    const reason = rule.match(call, ctx)
    if (reason) return destructive(rule.id, reason, raw)
  }
  return { risk: 'ordinary' }
}

/**
 * The command `find -exec`/`-execdir`/`-ok`/`-okdir` runs, with `{}` standing for what it finds: a path inside its
 * start folder when every start folder is inside the bot's folders, else a path that can't be placed.
 */
function findExec(args: readonly Word[], ctx: CommandContext, cwd: string | undefined): Word[] | undefined {
  const at = args.findIndex((arg) => /^-(exec|execdir|ok|okdir)$/.test(arg.text))
  if (at < 0) return undefined
  const roots: Word[] = []
  for (const arg of args) {
    if (/^[-(!]/.test(arg.text) && arg.text !== '-') break
    roots.push(arg)
  }
  const starts = roots.length ? roots : [{ text: '.', dynamic: false, glob: false, tilde: false }]
  const inside = starts.every((root) => {
    const place = placeOf(root, ctx, cwd)
    return place.kind === 'path' && insideFolders(place.path, ctx)
  })
  const found: Word = inside ? { ...starts[0], text: `${starts[0].text.replace(/[\\/]+$/, '')}/found` } : { text: '{}', dynamic: true, glob: false, tilde: false }
  const words: Word[] = []
  for (const arg of args.slice(at + 1)) {
    if (arg.text === ';' || arg.text === '\\;' || arg.text === '\\' || arg.text === '+') break
    words.push(arg.text === '{}' ? found : arg)
  }
  return words.length ? words : undefined
}

/** The folder a `cd` leads to, or undefined when it can't be known. */
function cdTarget(args: readonly Word[], ctx: CommandContext, cwd: string | undefined): string | undefined {
  const target = args.find((arg) => !/^-(L|P|e|Path|LiteralPath)$/i.test(arg.text))
  if (target?.text === '-') return undefined
  if (!target) return ctx.home !== undefined && ctx.platform !== 'win32' ? absolute(ctx.home, ctx, undefined) : cwd
  const place = placeOf(target, ctx, cwd)
  return place.kind === 'path' ? place.path : undefined
}

const WRAPPERS: Record<string, { flagsWithValue?: readonly string[]; positional?: number }> = {
  env: { flagsWithValue: ['-u', '--unset', '-C', '--chdir', '-S'] },
  nohup: {},
  time: {},
  command: {},
  builtin: {},
  exec: { flagsWithValue: ['-a'] },
  nice: { flagsWithValue: ['-n'] },
  ionice: { flagsWithValue: ['-c', '-n', '-p'] },
  stdbuf: { flagsWithValue: ['-i', '-o', '-e'] },
  timeout: { flagsWithValue: ['-s', '--signal', '-k', '--kill-after'], positional: 1 },
  caffeinate: { flagsWithValue: ['-t', '-w'] },
  xargs: { flagsWithValue: ['-I', '-i', '-n', '-L', '-l', '-P', '-d', '-s', '-a', '-E', '-e'] },
  'start-job': {},
  // BusyBox runs the applet it names (`busybox rm …`); `.` and `source` run what they name (PowerShell dot-sources a
  // command too: `. Remove-Item …`). A script file it names stays a script, which is not read.
  busybox: {},
  '.': {},
  source: {}
}

/**
 * The words with leading assignments and wrappers (`env`, `nohup`, `xargs`, `busybox`, …) taken off, and the folder the
 * wrapped command runs in (`env -C`; undefined when it can't be known); undefined when no command is left.
 */
function unwrap(input: readonly Word[], ctx: CommandContext, cwd: string | undefined): { words: Word[]; stdinArgs: boolean; cwd: string | undefined } | undefined {
  let words = [...input]
  let stdinArgs = false
  for (let guard = 0; guard < 16; guard++) {
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text) && !words[0].tilde) words = words.slice(1)
    if (!words.length) return undefined
    const name = commandName(words[0].text)
    const wrapper = WRAPPERS[name]
    if (!wrapper || words[0].dynamic) return { words, stdinArgs, cwd }
    if (name === 'xargs') stdinArgs = true
    let i = 1
    while (i < words.length && words[i].text.startsWith('-') && words[i].text.length > 1) {
      const flag = words[i].text
      // `env -C dir`, `--chdir dir`, `--chdir=dir`: the command runs there.
      if (name === 'env' && (flag === '-C' || flag === '--chdir' || flag.startsWith('--chdir=') || /^-C./.test(flag))) {
        const target = flag.startsWith('--chdir=') ? { ...words[i], text: flag.slice('--chdir='.length) } : /^-C./.test(flag) ? { ...words[i], text: flag.slice(2) } : words[i + 1]
        const place = target ? placeOf(target, ctx, cwd) : undefined
        cwd = place?.kind === 'path' ? place.path : undefined
      }
      if (wrapper.flagsWithValue?.includes(flag)) i++
      i++
    }
    if (name === 'env') while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].text)) i++
    i += wrapper.positional ?? 0
    words = words.slice(i)
    if (!words.length) return undefined
  }
  // Wrapped deeper than it reads: it can't tell what runs.
  return { words: [{ text: '', dynamic: true, glob: false, tilde: false }], stdinArgs, cwd }
}

/**
 * The script a shell runs: `sh -c "…"`, `cmd /c …`, `powershell -Command …`, `wsl …`. `hidden` when it runs text it
 * can't read: an encoded command, a script from a variable, or a shell reading piped text. Undefined for anything else
 * (a shell running a script file is ordinary: the file is the bot's own work).
 */
function nestedScript(name: string, args: readonly Word[], piped: boolean): { script: string; platform?: CommandPlatform } | { hidden: string } | undefined {
  const texts = args.map((arg) => arg.text)
  if (SHELLS.has(name)) {
    const rest = args
    const c = rest.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg.text) || arg.text === '--command')
    if (c >= 0) {
      const script = rest[c + 1]
      if (!script) return undefined
      if (script.dynamic) return { hidden: 'It runs a shell script held in a variable.' }
      return { script: script.text }
    }
    const scriptFile = rest.find((arg) => !arg.text.startsWith('-'))
    if (scriptFile?.dynamic) return { hidden: 'It runs a shell script it can’t read.' }
    if (!scriptFile && piped) return { hidden: 'It pipes text into a shell.' }
    if (rest.some((arg) => arg.text === '-s') && piped) return { hidden: 'It pipes text into a shell.' }
    return undefined
  }
  if (POWERSHELLS.has(name)) {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i].text.toLowerCase()
      if (!flag.startsWith('-') && !flag.startsWith('/')) {
        // Windows PowerShell runs its first argument that is not a parameter as a command.
        if (args.slice(i).some((arg) => arg.dynamic)) return { hidden: 'It runs PowerShell text held in a variable.' }
        return /\.ps1$/i.test(args[i].text) ? undefined : { script: texts.slice(i).join(' ') }
      }
      const bare = flag.replace(/^[-/]+/, '')
      if (bare === 'ec' || (bare.length >= 1 && 'encodedcommand'.startsWith(bare)) || /^encodeda/.test(bare)) return { hidden: 'It runs an encoded PowerShell command.' }
      if (bare.length >= 1 && bare !== 'co' && 'command'.startsWith(bare)) {
        const rest = args.slice(i + 1)
        if (rest.length === 1 && rest[0].text === '-') return piped ? { hidden: 'It pipes text into PowerShell.' } : undefined
        if (rest.some((arg) => arg.dynamic)) return { hidden: 'It runs PowerShell text held in a variable.' }
        return { script: rest.map((arg) => arg.text).join(' ') }
      }
      if (bare === 'file' || bare === 'f') return undefined
      // A parameter that takes a value.
      if (['executionpolicy', 'ep', 'ex', 'configurationname', 'workingdirectory', 'wd', 'windowstyle', 'w', 'outputformat', 'of', 'inputformat', 'if', 'psconsolefile', 'version', 'v', 'settingsfile'].includes(bare)) i++
    }
    return piped ? { hidden: 'It pipes text into PowerShell.' } : undefined
  }
  if (name === 'cmd') {
    const c = args.findIndex((arg) => /^\/[ck]$/i.test(arg.text))
    if (c < 0) return piped ? { hidden: 'It pipes text into cmd.' } : undefined
    const rest = args.slice(c + 1)
    if (rest.some((arg) => arg.dynamic)) return { hidden: 'It runs cmd text held in a variable.' }
    return { script: rest.map((arg) => arg.text).join(' ') }
  }
  if (name === 'wsl') {
    let i = 0
    while (i < args.length && args[i].text.startsWith('-')) {
      if (['-d', '--distribution', '-u', '--user', '--cd'].includes(args[i].text)) i++
      if (['-e', '--exec', '--'].includes(args[i].text)) { i++; break }
      i++
    }
    const rest = args.slice(i)
    if (!rest.length) return piped ? { hidden: 'It pipes text into WSL.' } : undefined
    if (rest.some((arg) => arg.dynamic)) return { hidden: 'It runs Linux text held in a variable.' }
    return { script: rest.map((arg) => arg.text).join(' '), platform: 'linux' }
  }
  if (INTERPRETERS.has(name) && piped && !args.some((arg) => !arg.text.startsWith('-') || arg.text === '-c' || arg.text === '-e')) {
    return { hidden: 'It pipes text into an interpreter.' }
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// The matchers.
// ---------------------------------------------------------------------------------------------------------------------

function matchHidden(call: CommandCall): string | undefined {
  if (call.name === 'source' || call.name === '.') {
    const file = call.args[0]
    if (file?.dynamic) return 'It runs a script it can’t read.'
  }
  return undefined
}

function matchElevation(call: CommandCall): string | undefined {
  if (['sudo', 'su', 'doas', 'runas', 'pkexec', 'gsudo', 'sudo-rs'].includes(call.name)) return `It runs as administrator (${call.name}).`
  if (['start-process', 'saps', 'start'].includes(call.name)) {
    const verb = call.args.findIndex((arg) => /^-verb$/i.test(arg.text))
    if (verb >= 0 && /^runas$/i.test(call.args[verb + 1]?.text ?? '')) return 'It starts a program as administrator.'
  }
  return undefined
}

const REGISTRY_PATH = /^(HKLM|HKCU|HKCR|HKU|HKCC|HKEY_[A-Z_]+):?(\\|\/|$)|^Registry::/i
const REGISTRY_CMDLETS = new Set(['set-item', 'si', 'new-item', 'ni', 'remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'set-itemproperty', 'sp', 'new-itemproperty',
  'remove-itemproperty', 'rp', 'rename-itemproperty', 'rnp', 'clear-itemproperty', 'clp', 'rename-item', 'rni', 'move-item', 'mi', 'copy-item', 'cpi', 'clear-item', 'cli'])

function matchSystem(call: CommandCall, ctx: CommandContext): string | undefined {
  const { name } = call
  const sub = (call.args.find((arg) => !arg.text.startsWith('-'))?.text ?? '').toLowerCase()
  const has = (pattern: RegExp) => call.args.some((arg) => pattern.test(arg.text))
  if (name === 'reg' && /^(add|delete|import|restore|load|unload|copy)$/.test(sub)) return `It changes the registry (reg ${sub}).`
  if (REGISTRY_CMDLETS.has(name) && call.args.some((arg) => REGISTRY_PATH.test(arg.text))) return 'It changes the registry.'
  if (['regedit', 'regedt32', 'bcdedit', 'bcdboot', 'diskpart', 'format', 'format-volume', 'clear-disk', 'initialize-disk', 'remove-partition',
    'fdisk', 'sfdisk', 'gdisk', 'cfdisk', 'parted', 'wipefs', 'diskutil', 'shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer',
    'restart-computer', 'csrutil', 'spctl', 'nvram', 'netsh', 'iptables', 'ip6tables', 'nft', 'ufw', 'pfctl', 'firewall-cmd', 'setx',
    'set-executionpolicy', 'takeown', 'set-service', 'stop-service', 'new-service', 'remove-service', 'suspend-service', 'restart-service',
    'set-netfirewallrule', 'new-netfirewallrule', 'remove-netfirewallrule', 'disable-netadapter', 'set-mppreference', 'add-mppreference',
    'vssadmin', 'wbadmin', 'cipher', 'sysctl', 'modprobe', 'rmmod', 'insmod', 'update-grub', 'grub-install', 'mount', 'umount'].includes(name)) {
    if (name === 'diskutil' && /^(list|info|activity)$/.test(sub)) return undefined
    if (name === 'sysctl' && !has(/^-w$|=/)) return undefined
    if (name === 'mount' && !call.args.length) return undefined
    if (name === 'cipher' && !has(/^\/w/i)) return undefined
    if (name === 'netsh' && !has(/^(set|add|delete|del|reset|install|uninstall|import|restore)$/i)) return undefined
    if (name === 'iptables' || name === 'ip6tables') if (has(/^-(L|S|-list)$/) && !has(/^-(A|D|I|R|F|X|P|N|-append|-delete|-insert|-flush)$/)) return undefined
    if (name === 'ufw' && /^status$/.test(sub)) return undefined
    if (name === 'spctl' && has(/^--(status|assess)$/)) return undefined
    if (name === 'csrutil' && sub === 'status') return undefined
    if (name === 'nvram' && !has(/=|^-d$|^-c$/)) return undefined
    return `It changes the system (${name}).`
  }
  if (/^mkfs(\.|$)/.test(name) || name === 'mkswap' || name === 'newfs') return `It formats a disk (${name}).`
  if (name === 'dd' && has(/^of=\/dev\//)) return 'It writes straight to a device (dd).'
  if (name === 'systemctl' && /^(enable|disable|stop|mask|kill|restart|isolate|poweroff|reboot|halt|set-default|daemon-reexec)$/.test(sub)) return `It changes a service (systemctl ${sub}).`
  if (name === 'service' && call.args.length >= 2 && /^(stop|restart)$/i.test(call.args[1].text)) return 'It stops a service.'
  if (name === 'launchctl' && !/^(list|print|print-disabled|help|version|blame|dumpstate|getenv|managerpid|manageruid|managername|error)$/.test(sub)) return `It changes a launch agent or service (launchctl ${sub}).`
  if (name === 'sc' && /^(config|delete|stop|create|failure|sdset|pause)$/.test(sub)) return `It changes a service (sc ${sub}).`
  if (name === 'schtasks' && has(/^\/(create|delete|change|end)$/i)) return 'It changes a scheduled task.'
  if (['register-scheduledtask', 'unregister-scheduledtask', 'set-scheduledtask', 'disable-scheduledtask', 'stop-scheduledtask'].includes(name)) return 'It changes a scheduled task.'
  if (name === 'crontab' && (has(/^-r$/) || (call.args.length > 0 && !has(/^-l$/)) || (call.piped && !has(/^-l$/)))) return 'It replaces or removes the crontab.'
  if (name === 'defaults' && /^(write|delete|import|rename)$/.test(sub)) return `It changes macOS settings (defaults ${sub}).`
  if (['chmod', 'chown', 'chgrp', 'icacls'].includes(name)) {
    const recursive = name === 'icacls' ? has(/^\/t$/i) : has(/^-[A-Za-z]*R[A-Za-z]*$|^--recursive$/)
    if (!recursive) return undefined
    const targets = name === 'icacls' ? call.args.slice(0, 1) : positional(call.args).slice(1)
    const outside = firstOutside(targets, call, ctx)
    if (outside) return `It changes permissions of everything under ${outside}.`
  }
  return undefined
}

function matchDelete(call: CommandCall, ctx: CommandContext): string | undefined {
  const { name, args } = call
  let targets: Word[] | undefined
  if (['rm', 'unlink', 'shred', 'srm', 'trash', 'trash-put', 'gio', 'rimraf'].includes(name)) {
    if (name === 'gio' && args[0]?.text !== 'remove' && args[0]?.text !== 'trash') return undefined
    targets = name === 'gio' ? positional(args.slice(1)) : psTargets(args) ?? positional(args)
  } else if (['rmdir', 'del', 'erase', 'rd'].includes(name)) {
    targets = psTargets(args) ?? positional(args, ctx.platform === 'win32' || name !== 'rmdir')
  } else if (['remove-item', 'ri', 'clear-recyclebin'].includes(name)) {
    if (name === 'clear-recyclebin') return 'It empties the recycle bin.'
    targets = psTargets(args) ?? positional(args).flatMap(splitList)
  } else if (name === 'find') {
    const execIndex = args.findIndex((arg) => /^-(exec|execdir|ok|okdir)$/.test(arg.text))
    const deletes = args.some((arg) => arg.text === '-delete')
      || (execIndex >= 0 && ['rm', 'unlink', 'shred', 'rmdir', 'mv'].includes(commandName(args[execIndex + 1]?.text ?? '')))
    if (!deletes) return undefined
    const roots = []
    for (const arg of args) {
      if (/^[-(!]/.test(arg.text) && arg.text !== '-') break
      roots.push(arg)
    }
    targets = roots.length ? roots : [{ text: '.', dynamic: false, glob: false, tilde: false }]
  } else if (name === 'git') {
    const git = gitCall(call, ctx)
    if (!git || git.sub !== 'clean' || !git.args.some((arg) => /^-[A-Za-z]*f[A-Za-z]*$|^--force$/.test(arg.text))) return undefined
    return insideFolders(git.repo, ctx) ? undefined : `It deletes untracked files in ${git.repo ?? 'a repository whose folder isn’t known'}, outside the bot’s folders.`
  } else if (name === 'rsync') {
    if (!args.some((arg) => /^--delete/.test(arg.text) || arg.text === '--remove-source-files')) return undefined
    const paths = positional(args)
    targets = args.some((arg) => arg.text === '--remove-source-files') ? paths : paths.slice(-1)
  } else if (name === 'robocopy') {
    if (!args.some((arg) => /^\/(mir|purge|mov|move)$/i.test(arg.text))) return undefined
    targets = positional(args, true).slice(0, 2)
  } else {
    return undefined
  }
  const outside = firstOutside(targets, call, ctx)
  return outside ? `It deletes ${outside}, outside the bot’s folders.` : undefined
}

function matchMove(call: CommandCall, ctx: CommandContext): string | undefined {
  const { name, args } = call
  let paths: Word[]
  if (['mv', 'move'].includes(name)) paths = psTargets(args, ['-path', '-literalpath', '-destination']) ?? positional(args, name === 'move')
  else if (['move-item', 'mi', 'rename-item', 'rni', 'ren', 'rename'].includes(name)) paths = psTargets(args, ['-path', '-literalpath', '-destination']) ?? positional(args, name === 'ren' || name === 'rename')
  else return undefined
  // `-t <dir>` names where they go.
  const t = args.findIndex((arg) => arg.text === '-t' || arg.text === '--target-directory')
  if (t >= 0 && args[t + 1]) paths = [...paths, args[t + 1]]
  // A rename names only the new name, in the same folder.
  if (['rename-item', 'rni', 'ren', 'rename'].includes(name)) paths = paths.slice(0, 1)
  const outside = firstOutside(paths, call, ctx)
  return outside ? `It moves ${outside}, outside the bot’s folders.` : undefined
}

const NULL_TARGETS = new Set(['/dev/null', 'nul', '$null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'con', '&1', '&2'])

function matchOverwrite(call: CommandCall, ctx: CommandContext): string | undefined {
  for (const redirect of call.redirects) {
    if (redirect.append) continue
    if (NULL_TARGETS.has(redirect.target.text.toLowerCase())) continue
    // The shell opens a redirect in its own folder, before a wrapper moves the command.
    const outside = firstOutside([redirect.target], 'shellCwd' in call ? { ...call, cwd: call.shellCwd } : call, ctx)
    if (outside) return `It overwrites ${outside}, outside the bot’s folders.`
  }
  const { name, args } = call
  let targets: Word[] = []
  const appends = args.some((arg) => /^(-a|--append|-append)$/i.test(arg.text))
  if (name === 'tee' && !appends) targets = positional(args)
  else if (['set-content', 'out-file', 'clear-content', 'clc'].includes(name) && !appends)
    targets = psTargets(args, ['-path', '-literalpath', '-filepath']) ?? positional(args).slice(0, 1)
  else if (['cp', 'copy', 'xcopy', 'copy-item', 'cpi', 'install'].includes(name)) {
    const paths = psTargets(args, ['-destination']) ?? positional(args, name === 'copy' || name === 'xcopy')
    const t = args.findIndex((arg) => arg.text === '-t' || arg.text === '--target-directory')
    targets = t >= 0 && args[t + 1] ? [args[t + 1]] : paths.length > 1 ? paths.slice(-1) : []
    if (['copy-item', 'cpi'].includes(name) && !args.some((arg) => /^-destination$/i.test(arg.text))) targets = positional(args).slice(1, 2)
  } else if (name === 'dd') {
    targets = args.filter((arg) => arg.text.startsWith('of=')).map((arg) => ({ ...arg, text: arg.text.slice(3) }))
  } else if (name === 'truncate') targets = positional(args).filter((arg) => !/^[+-]?\d/.test(arg.text))
  else return undefined
  const outside = firstOutside(targets, call, ctx)
  return outside ? `It overwrites ${outside}, outside the bot’s folders.` : undefined
}

function matchGit(call: CommandCall, ctx: CommandContext): string | undefined {
  if (call.name !== 'git') return undefined
  const git = gitCall(call, ctx)
  if (!git) return undefined
  const texts = git.args.map((arg) => arg.text)
  const has = (pattern: RegExp) => texts.some((text) => pattern.test(text))
  // What a push destroys is on the remote, wherever the local clone is: never ordinary, even from the bot's own folders.
  if (git.sub === 'push' && (has(/^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--delete|-d|--prune)$/) || has(/^-[A-Za-z]*f[A-Za-z]*$/)
    || positional(git.args).slice(1).some((arg) => /^[+:]/.test(arg.text) || arg.dynamic)))
    return 'It force-pushes, or deletes or overwrites branches on the remote.'
  let what: string | undefined
  switch (git.sub) {
    case 'reset': if (has(/^--(hard|merge|keep)$/)) what = 'resets with --hard'; break
    case 'branch': if (has(/^-[A-Za-z]*D[A-Za-z]*$/) || (has(/^(--delete|-d)$/) && has(/^(--force|-f)$/))) what = 'force-deletes a branch'; break
    case 'tag': if (has(/^(-d|--delete)$/)) what = 'deletes a tag'; break
    case 'filter-branch': case 'filter-repo': what = 'rewrites history'; break
    case 'update-ref': if (has(/^-d$/)) what = 'deletes a ref'; break
    case 'reflog': if (/^(expire|delete)$/.test(texts[0] ?? '')) what = 'drops the reflog'; break
    case 'gc': if (has(/^--prune=(now|all)$/)) what = 'prunes unreachable commits now'; break
    case 'checkout': if (has(/^--$/) || has(/^\.$/) || has(/^(-f|--force)$/)) what = 'discards changes'; break
    case 'restore': if (!(has(/^(--staged|-S)$/) && !has(/^(--worktree|-W)$/))) what = 'discards changes'; break
    case 'stash': if (/^(drop|clear)$/.test(texts[0] ?? '')) what = 'drops stashes'; break
    case 'switch': if (has(/^(-f|--force|--discard-changes|-C|--force-create)$/)) what = 'discards changes'; break
    case '*dynamic*': what = 'runs a Git command named by a variable'; break
    default: break
  }
  if (!what) return undefined
  return insideFolders(git.repo, ctx) ? undefined : `It ${what} in ${git.repo ?? 'a repository whose folder isn’t known'}, outside the bot’s folders.`
}

function matchUninstall(call: CommandCall): string | undefined {
  const { name, args } = call
  const texts = args.map((arg) => arg.text.toLowerCase())
  const sub = texts.find((text) => !text.startsWith('-')) ?? ''
  const global = texts.some((text) => text === '-g' || text === '--global' || text === '--location=global')
  if (['npm', 'pnpm'].includes(name) && /^(uninstall|remove|rm|r|un|unlink)$/.test(sub) && global) return `It uninstalls a global package (${name}).`
  if (name === 'yarn' && texts[0] === 'global' && /^(remove|uninstall)$/.test(texts[1] ?? '')) return 'It uninstalls a global package (yarn).'
  if (['brew', 'port'].includes(name) && /^(uninstall|remove|rm|zap)$/.test(sub)) return `It uninstalls software (${name}).`
  if (['apt', 'apt-get', 'aptitude', 'dnf', 'yum', 'zypper', 'apk'].includes(name) && /^(remove|purge|autoremove|erase|del|rm)$/.test(sub)) return `It uninstalls software (${name}).`
  if (name === 'pacman' && texts.some((text) => /^-R/.test(text) || text === '--remove')) return 'It uninstalls software (pacman).'
  if (['snap', 'flatpak'].includes(name) && /^(remove|uninstall)$/.test(sub)) return `It uninstalls software (${name}).`
  if (['winget', 'choco', 'scoop'].includes(name) && /^(uninstall|remove|rm)$/.test(sub)) return `It uninstalls software (${name}).`
  if (['pip', 'pip3', 'pipx', 'gem', 'cargo', 'go', 'dotnet', 'conda', 'mamba', 'uv'].includes(name) && /^uninstall$|^remove$/.test(sub)) {
    if (name === 'dotnet' && texts[1] !== 'uninstall' && !texts.includes('-g') && !texts.includes('--global')) return undefined
    if (['uv'].includes(name) && !texts.includes('pip') && !texts.includes('tool')) return undefined
    return `It uninstalls software (${name}).`
  }
  if (name === 'uv' && /^(pip|tool)$/.test(sub) && texts[texts.indexOf(sub) + 1] === 'uninstall') return 'It uninstalls software (uv).'
  if (INTERPRETERS.has(name) && texts[0] === '-m' && texts[1] === 'pip' && texts[2] === 'uninstall') return 'It uninstalls software (pip).'
  if (['uninstall-package', 'uninstall-module', 'uninstall-script', 'remove-appxpackage', 'uninstall-windowsfeature', 'disable-windowsoptionalfeature', 'msiexec'].includes(name)) {
    if (name === 'msiexec' && !texts.some((text) => /^[/-]x$|^\/uninstall$/.test(text))) return undefined
    return `It uninstalls software (${name}).`
  }
  return undefined
}

function matchKill(call: CommandCall): string | undefined {
  if (['kill', 'pkill', 'killall', 'taskkill', 'tskill', 'stop-process', 'spps', 'xkill'].includes(call.name)) {
    if (call.name === 'kill' && call.args.some((arg) => /^-l$|^-L$/.test(arg.text))) return undefined
    return `It stops processes (${call.name}).`
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// Arguments and paths.
// ---------------------------------------------------------------------------------------------------------------------

/** A command's name: no folder, lower case, no `.exe`/`.cmd`/`.bat`/`.com`. */
function commandName(text: string): string {
  const base = text.replace(/^.*[\\/]/, '').toLowerCase()
  return base.replace(/\.(exe|cmd|bat|com)$/, '')
}

/**
 * The positional arguments: no `-flag` (all after `--` count), and with `slashSwitches` no `/x` switch of cmd's.
 */
function positional(args: readonly Word[], slashSwitches = false): Word[] {
  const out: Word[] = []
  let ended = false
  for (const arg of args) {
    if (!ended && arg.text === '--') { ended = true; continue }
    if (!ended && arg.text.startsWith('-') && arg.text.length > 1 && !arg.dynamic) continue
    if (!ended && slashSwitches && /^\/[A-Za-z?]([:][^\\/]*)?$/.test(arg.text)) continue
    out.push(arg)
  }
  return out
}

/** PowerShell parameters whose value is not a path. */
const PS_VALUE_PARAMS = new Set(['-filter', '-include', '-exclude', '-credential', '-stream', '-encoding', '-value', '-itemtype', '-name', '-newname', '-id', '-processname', '-verb', '-argumentlist', '-delimiter'])

/**
 * The paths of a PowerShell-style call when it names them with `-Path`/`-LiteralPath` (and `names`), or undefined
 * when it uses none of those (read positionally instead). Comma lists are split.
 */
function psTargets(args: readonly Word[], names: readonly string[] = ['-path', '-literalpath']): Word[] | undefined {
  if (!args.some((arg) => arg.text.startsWith('-') && arg.text.length > 2 && !/^--/.test(arg.text))) return undefined
  const out: Word[] = []
  let named = false
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text.toLowerCase()
    const colon = /^(-[a-z]+):(.+)$/.exec(args[i].text)
    if (colon && names.includes(colon[1].toLowerCase())) { named = true; out.push(...splitList({ ...args[i], text: colon[2] })); continue }
    if (names.includes(text)) { named = true; if (args[i + 1]) out.push(...splitList(args[i + 1])); i++; continue }
    if (PS_VALUE_PARAMS.has(text)) { i++; continue }
    if (text.startsWith('-')) continue
    out.push(...splitList(args[i]))
  }
  return named || out.length ? out : undefined
}

function splitList(word: Word): Word[] {
  return word.text.includes(',') ? word.text.split(',').filter(Boolean).map((text) => ({ ...word, text })) : [word]
}

type Place = { kind: 'path'; path: string } | { kind: 'unknown'; why: string }

/** Where a word points, as an absolute normalised path, or why that can't be known. */
function placeOf(word: Word, ctx: CommandContext, cwd: string | undefined): Place {
  if (word.dynamic) return { kind: 'unknown', why: word.text ? `${word.text} (a variable)` : 'paths it reads from its input' }
  let text = word.text
  if (word.tilde) {
    if (ctx.home === undefined || !/^~([\\/]|$)/.test(text)) return { kind: 'unknown', why: text }
    text = ctx.home + text.slice(1)
  }
  if (word.glob) {
    // A brace pattern can name any path.
    if (text.includes('{') && text.includes('}')) return { kind: 'unknown', why: text }
    // A pattern stays inside its folder unless a part of it could match `..` (one starting with a dot, `?` or `[`).
    const parts = text.split(/[\\/]/)
    if (parts.some((part) => /[*?[{]/.test(part) && /^[.?[{]/.test(part))) return { kind: 'unknown', why: text }
    text = parts.map((part) => (/[*?[{]/.test(part) ? '_pattern_' : part)).join('/')
  }
  const path = absolute(text, ctx, cwd)
  return path === undefined ? { kind: 'unknown', why: text } : { kind: 'path', path }
}

/** The first of `words` not inside the bot's folders, as the owner should read it; undefined when all are inside. */
function firstOutside(words: readonly Word[], call: CommandCall, ctx: CommandContext): string | undefined {
  for (const word of words) {
    const place = placeOf(word, ctx, call.cwd)
    if (place.kind === 'unknown') return place.why
    if (!insideFolders(place.path, ctx)) return word.text
  }
  return undefined
}

function insideFolders(path: string | undefined, ctx: CommandContext): boolean {
  if (path === undefined) return false
  const fold = ctx.platform === 'linux' ? (value: string) => value : (value: string) => value.toLowerCase()
  const target = fold(path)
  return ctx.botFolders.some((folder) => {
    const root = absolute(folder, ctx, undefined)
    if (root === undefined) return false
    const base = fold(root)
    return target === base || target.startsWith(base.endsWith('/') ? base : `${base}/`)
  })
}

/**
 * `text` as an absolute path with `/` separators and no `.` or `..` parts, resolved against `cwd`; undefined when it
 * can't be placed (a relative path with no known folder, a drive-relative `C:x`).
 */
function absolute(text: string, ctx: CommandContext, cwd: string | undefined): string | undefined {
  let path = text
  if (ctx.platform === 'win32') {
    path = path.replace(/\\/g, '/')
    // Git Bash's `/c/…` is `C:/…`.
    const bash = /^\/([A-Za-z])(\/|$)(.*)$/.exec(path)
    if (bash) path = `${bash[1].toUpperCase()}:/${bash[3]}`
    if (/^[A-Za-z]:(?!\/)/.test(path)) return undefined
    if (/^\/\/[?.]\//.test(path)) path = path.slice(4)
  }
  let root: string
  let rest: string
  if (ctx.platform === 'win32' && /^[A-Za-z]:\//.test(path)) { root = `${path[0].toUpperCase()}:/`; rest = path.slice(3) }
  else if (ctx.platform === 'win32' && path.startsWith('//')) { root = '//'; rest = path.slice(2) }
  else if (path.startsWith('/')) { root = '/'; rest = path.slice(1) }
  else {
    if (cwd === undefined) return undefined
    return absolute(`${cwd.replace(/\/$/, '')}/${path}`, ctx, undefined)
  }
  const parts: string[] = []
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return root + parts.join('/')
}

interface GitCall { sub: string; args: Word[]; repo: string | undefined }

function gitCall(call: CommandCall, ctx: CommandContext): GitCall | undefined {
  let repo = call.cwd
  let i = 0
  const args = call.args
  while (i < args.length && args[i].text.startsWith('-')) {
    const text = args[i].text
    if (text === '-C' && args[i + 1]) {
      const place = placeOf(args[i + 1], ctx, repo)
      repo = place.kind === 'path' ? place.path : undefined
      i += 2
      continue
    }
    const value = /^--(git-dir|work-tree)=(.+)$/.exec(text)
    if (value) {
      const place = placeOf({ ...args[i], text: value[2] }, ctx, repo)
      repo = place.kind === 'path' ? place.path : undefined
    }
    if (text === '-c' || text === '--git-dir' || text === '--work-tree' || text === '--namespace') {
      if (text !== '-c') repo = undefined
      i += 2
      continue
    }
    i++
  }
  const sub = args[i]
  if (!sub) return undefined
  if (sub.dynamic) return { sub: '*dynamic*', args: [], repo }
  return { sub: sub.text.toLowerCase(), args: args.slice(i + 1), repo }
}

// ---------------------------------------------------------------------------------------------------------------------
// The lexer.
// ---------------------------------------------------------------------------------------------------------------------

/** Splits a script into segments of words, as a POSIX shell, cmd or PowerShell would. */
function lex(script: string, platform: CommandPlatform): Segment[] {
  const segments: Segment[] = []
  let words: Word[] = []
  let redirects: Redirect[] = []
  let subs: string[] = []
  let piped = false
  let segStart = 0
  let word: Word | undefined
  let pendingRedirect: { append: boolean } | undefined
  const posixEscapes = platform !== 'win32'

  const startWord = (): Word => (word ??= { text: '', dynamic: false, glob: false, tilde: false })
  const endWord = (): void => {
    if (!word) return
    if (pendingRedirect) {
      redirects.push({ append: pendingRedirect.append, target: word })
      pendingRedirect = undefined
    } else if (!word.dynamic && !word.glob && (word.text === '{' || word.text === '}' || word.text === '(' || word.text === ')')) {
      // A group or a script block: the words beside it are commands of their own.
      word = undefined
      endSegment(false, i)
      return
    } else {
      words.push(word)
    }
    word = undefined
  }
  const endSegment = (nextPiped: boolean, at: number): void => {
    endWord()
    if (words.length || redirects.length || subs.length) segments.push({ words, redirects, piped, raw: script.slice(segStart, at), subs })
    words = []
    redirects = []
    subs = []
    piped = nextPiped
    segStart = at
  }

  let i = 0
  const n = script.length
  while (i < n) {
    const ch = script[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); i++; continue }
    if (ch === '\n' || ch === ';') { endSegment(false, i); i++; segStart = i; continue }
    if (ch === '#' && !word && platform !== 'win32' && (i === 0 || /\s/.test(script[i - 1]))) {
      while (i < n && script[i] !== '\n') i++
      continue
    }
    if (ch === '&') {
      if (script[i + 1] === '&') { endSegment(false, i); i += 2; segStart = i; continue }
      if (script[i + 1] === '>') {
        endWord()
        const append = script[i + 2] === '>'
        pendingRedirect = { append }
        i += append ? 3 : 2
        continue
      }
      endSegment(false, i); i++; segStart = i; continue
    }
    if (ch === '|') {
      if (script[i + 1] === '|') { endSegment(false, i); i += 2; segStart = i; continue }
      endSegment(true, i); i++; segStart = i; continue
    }
    if ((ch === '<' || ch === '>') && script[i + 1] === '(') {
      const close = matching(script, i + 1)
      subs.push(script.slice(i + 2, close))
      const w = startWord()
      w.dynamic = true
      i = close + 1
      continue
    }
    if (ch === '>' || (ch === '*' && script[i + 1] === '>' && !word)) {
      if (ch === '*') i++
      // A file descriptor written just before it (`2>`) is part of the redirect.
      if (word && /^\d+$/.test(word.text) && !word.dynamic) word = undefined
      else endWord()
      const append = script[i + 1] === '>'
      let j = i + (append ? 2 : 1)
      if (script[j] === '|') j++
      if (script[j] === '&' && /[\d-]/.test(script[j + 1] ?? '')) {
        // `>&2`, `2>&1`: a copy of another stream.
        i = j + 2
        continue
      }
      pendingRedirect = { append }
      i = j
      continue
    }
    if (ch === '<') {
      endWord()
      // Input: the next word is read, not written. A here-document's marker too.
      i += script[i + 1] === '<' ? (script[i + 2] === '<' ? 3 : 2) : 1
      while (i < n && (script[i] === ' ' || script[i] === '\t')) i++
      while (i < n && !/[\s;&|<>()]/.test(script[i])) i++
      continue
    }
    if (ch === '(' && !word && words.length) {
      // An argument in parentheses (PowerShell's `iex (…)`): its value is not known here, and it runs first.
      const close = matching(script, i)
      subs.push(script.slice(i + 1, close))
      const w = startWord()
      w.dynamic = true
      w.text += script.slice(i, close + 1)
      i = close + 1
      continue
    }
    if ((ch === '(' || ch === ')') && !word) {
      endSegment(false, i); i++; segStart = i; continue
    }
    if (ch === '{' && !word && script[i + 1] === '}') { startWord().text += '{}'; i += 2; continue }
    if (ch === '{' && !word) {
      const close = script.indexOf('}', i)
      const space = script.slice(i).search(/\s/)
      const brace = close > i + 1 && (space < 0 || close < i + space)
      if (!brace) { endSegment(false, i); i++; segStart = i; continue }
    }
    if (ch === '}' && !word) { endSegment(false, i); i++; segStart = i; continue }
    if (ch === "'") {
      const close = script.indexOf("'", i + 1)
      const end = close < 0 ? n : close
      startWord().text += script.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      const w = startWord()
      i++
      while (i < n && script[i] !== '"') {
        const c = script[i]
        if (c === '\\' && posixEscapes && /["\\$`]/.test(script[i + 1] ?? '')) { w.text += script[i + 1]; i += 2; continue }
        if (c === '`' && !posixEscapes && i + 1 < n) {
          // PowerShell's escape inside a string.
          w.text += script[i + 1]
          i += 2
          continue
        }
        if (c === '$' || c === '`' || c === '%') {
          const used = substitution(script, i, w, subs, platform)
          if (used > i) { i = used; continue }
        }
        w.text += c
        i++
      }
      i++
      continue
    }
    if (ch === '\\') {
      const w = startWord()
      // On Windows a backslash is a folder separator; elsewhere it escapes the next character.
      if (!posixEscapes) { w.text += ch; i++; continue }
      if (script[i + 1] !== '\n') w.text += script[i + 1] ?? ''
      i += 2
      continue
    }
    if (ch === '$' || ch === '`' || ch === '%') {
      const w = startWord()
      const used = substitution(script, i, w, subs, platform)
      if (used > i) { i = used; continue }
      w.text += ch
      i++
      continue
    }
    const w = startWord()
    if (ch === '~' && w.text === '') w.tilde = true
    if (ch === '*' || ch === '?' || ch === '[' || ch === '{') w.glob = true
    w.text += ch
    i++
  }
  endSegment(false, n)
  return segments
}

/**
 * Reads a `$…`, backtick or `%NAME%` at `at` into `word` (marking it dynamic, and keeping a substitution's text in
 * `subs`), and returns the index after it; `at` itself when the character is literal there.
 */
function substitution(script: string, at: number, word: Word, subs: string[], platform: CommandPlatform): number {
  const ch = script[at]
  if (ch === '`') {
    if (platform === 'win32') {
      // PowerShell's escape character, outside a string: the next character is literal.
      const close = script.indexOf('`', at + 1)
      if (close < 0 || /\s/.test(script[at + 1] ?? ' ')) return at
    }
    const close = script.indexOf('`', at + 1)
    if (close < 0) return at
    subs.push(script.slice(at + 1, close))
    word.dynamic = true
    word.text += script.slice(at, close + 1)
    return close + 1
  }
  if (ch === '%') {
    const match = /^%[A-Za-z_][A-Za-z0-9_()]*%/.exec(script.slice(at))
    if (!match) return at
    word.dynamic = true
    word.text += match[0]
    return at + match[0].length
  }
  // `$`
  const next = script[at + 1]
  if (next === '(') {
    const close = matching(script, at + 1)
    subs.push(script.slice(at + 2, close))
    word.dynamic = true
    word.text += script.slice(at, close + 1)
    return close + 1
  }
  if (next === '{') {
    const close = script.indexOf('}', at + 2)
    const end = close < 0 ? script.length : close + 1
    word.dynamic = true
    word.text += script.slice(at, end)
    return end
  }
  const name = /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*|^\$[0-9#?*@!$_-]/i.exec(script.slice(at))
  if (!name) return at
  word.dynamic = true
  word.text += name[0]
  return at + name[0].length
}

/** The index of the `)` that closes the `(` at `open`, quotes respected; the end of the script when there is none. */
function matching(script: string, open: number): number {
  let depth = 0
  for (let i = open; i < script.length; i++) {
    const ch = script[i]
    if (ch === "'") { const close = script.indexOf("'", i + 1); if (close < 0) return script.length; i = close; continue }
    if (ch === '"') {
      i++
      while (i < script.length && script[i] !== '"') { if (script[i] === '\\') i++; i++ }
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return i }
  }
  return script.length
}
