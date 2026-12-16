/**
 * Which of a bot's commands need its owner's OK (docs/bots.md, "Run commands"). A bot with "Run commands" runs ordinary
 * commands at once; one that reaches outside its own folders or changes the computer waits for the owner. This file is
 * the one place that decides it: `COMMAND_RULES` is the ordered rule table, each rule's matcher beside it, and
 * `classifyCommand` reads a command against it. Pure and synchronous: it reads no file, so a symbolic link inside a bot's
 * folder that leads out of it is not seen.
 *
 * It reads a command the way a shell would split it: segments joined by `;`, `&&`, `||`, `|`, `&` and new lines, words
 * with their quotes, and the text of `sh -c`, `cmd /c`, `powershell -Command`, `$( … )` and backticks, read in turn.
 * Variables the command assigns itself (`D=…; mkdir "$D/x"`), `$HOME` and `~` are filled in before paths are judged,
 * when the shell reading it is known and nothing in the command could change them unseen. What it can't see into (an
 * encoded command, `eval` of a variable, text piped into a shell, a variable it can't fill in where it matters) waits
 * for the owner.
 */

export type CommandPlatform = 'win32' | 'darwin' | 'linux'

/** The shell that reads a command: it decides how variables are assigned and written. */
export type CommandShell = 'posix' | 'powershell' | 'cmd'

export interface CommandContext {
  /** The folder the command starts in. Absent: unknown, so a relative path can't be placed inside the bot's folders. */
  cwd?: string
  platform: CommandPlatform
  /**
   * The shell the runtime hands the command to. Absent: a POSIX shell on macOS and Linux; on Windows unknown, so no
   * variable is filled in (Git Bash, PowerShell and cmd write and assign them differently) until the command names a
   * shell itself (`powershell -Command …`, `bash -c …`).
   */
  shell?: CommandShell
  /** The bot's own folders (its files folder and its scratch folder): changes inside them are ordinary. */
  botFolders: readonly string[]
  /** The owner's home folder, to read `~/…` and `$HOME`. Absent: such a path is unknown. */
  home?: string
}

export type CommandRuleId =
  | 'hidden'
  | 'elevation'
  | 'system'
  | 'delete_outside'
  | 'move_outside'
  | 'overwrite_outside'
  | 'write_outside'
  | 'git_history'
  | 'install'
  | 'uninstall'
  | 'listener'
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
  /** The variables in `text`, in order, where a shell would fill them in. Only on a `dynamic` word. */
  refs?: Ref[]
  /** It holds a substitution or an expansion no variable lookup can fill in (`$( … )`, `${X:-y}`, `$1`). */
  opaque?: true
  /** It is a parenthesised argument (PowerShell's `if (…)`): its text was read as a command of its own. */
  paren?: true
  /** Where in `text` the first quoted or escaped character is; absent when none is. */
  quotedFrom?: number
  /** It is a shell assignment (`NAME=value`), read before its variables were filled in. */
  assign?: boolean
}

/** A variable in a word's text: `$NAME`, `${NAME}`, `$env:NAME` or `%NAME%`, its place and whether it was quoted. */
interface Ref {
  at: number
  length: number
  name: string
  kind: 'var' | 'env' | 'cmd'
  quoted: boolean
}

interface Redirect { append: boolean; target: Word }

/** What joins a segment to the one before or after it; `(` and `)` open and close a subshell. */
type Joint = ';' | '&&' | '||' | '|' | '&' | '(' | ')' | '{' | '}' | ''

interface Segment {
  words: Word[]
  redirects: Redirect[]
  /** Its standard input is the output of the segment before it (`a | b`). */
  piped: boolean
  /** The command text of the segment, as written. */
  raw: string
  /** The text of every `$( … )`, backtick and `<( … )` in it, read as commands of their own. */
  subs: string[]
  /** What joins it to the segment before it, and to the one after it. */
  before: Joint
  after: Joint
  /** How many subshells (`( … )`) it is inside. */
  depth: number
  /** It holds an expansion that assigns a variable (`${X:=y}`, `$(( x = 1 ))`). */
  sets?: true
}

/** One segment as a rule reads it: its command's name (lower case, no folder, no `.exe`) and its arguments. */
export interface CommandCall {
  name: string
  /** The command word as written, variables filled in: a path tells which program runs (`venv/bin/pip`). */
  program?: Word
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
  /** A virtual environment inside the bot's folders the command activated before this segment (`source venv/bin/activate`). */
  venv?: string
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
    why: 'Registry, boot, disks, services, scheduled tasks, firewall, shutdown and permissions outside its folders change the computer.',
    match: matchSystem
  },
  {
    id: 'listener',
    title: 'Servers open to the network',
    why: 'A server listening on every address, or a tunnel, lets other computers reach this one.',
    match: matchListener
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
    id: 'write_outside',
    title: 'Writing files outside its folders',
    why: 'New folders, files, links, appends and downloads outside the bot’s own folders change the owner’s files.',
    match: matchWrite
  },
  {
    id: 'git_history',
    title: 'Rewriting Git history outside its folders',
    why: 'A force push, a hard reset or a deleted branch can lose the owner’s commits.',
    match: matchGit
  },
  {
    id: 'install',
    title: 'Installing software outside its folders',
    why: 'System and global packages (brew, apt, the system pip, npm -g) change what the owner’s computer runs.',
    match: matchInstall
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
    const cwd = ctx.cwd === undefined ? undefined : absolute(ctx.cwd, ctx, undefined)
    return classifyScript(command, ctx, freshState(cwd, ctx.shell ?? (ctx.platform === 'win32' ? undefined : 'posix')), 0)
  } catch {
    return { risk: 'destructive', rule: 'hidden', reason: 'Mousse could not read this command.', segment: command.slice(0, 200) }
  }
}

/** The rule by its id. */
export function commandRule(id: CommandRuleId): CommandRule {
  return COMMAND_RULES.find((rule) => rule.id === id)!
}

// ---------------------------------------------------------------------------------------------------------------------
// What the shell knows as it reads a script: its folder, the variables the script assigned, an activated venv.
// ---------------------------------------------------------------------------------------------------------------------

interface ShellState {
  cwd: string | undefined
  /** The shell reading the script; undefined when not known, and then no variable is filled in. */
  shell: CommandShell | undefined
  /** Variables the script assigned (lower-case names in PowerShell); null when the value can't be known. */
  vars: Map<string, string | null>
  /**
   * No variable is filled in for the rest of the script: something in it can change one unseen (a loop, a function or
   * group, an assigning expansion, a script it sources).
   */
  off: boolean
  /** The environment may have changed (`read`, `unset`): only what the script assigned since is known, not `$HOME`. */
  lost: boolean
  /** A virtual environment inside the bot's folders the script activated. */
  venv: string | undefined
  /** The script sets `CDPATH`, so where a relative `cd` leads can't be known. */
  cdpath?: boolean
  /** The state before a segment that may not have run (`a && cd x`), until the `&&` chain it is in ends. */
  maybe?: Snapshot
}

type Snapshot = Pick<ShellState, 'cwd' | 'vars' | 'lost' | 'venv'>

function freshState(cwd: string | undefined, shell: CommandShell | undefined): ShellState {
  return { cwd, shell, vars: new Map(), off: false, lost: false, venv: undefined }
}

function snapshot(state: ShellState): Snapshot {
  return { cwd: state.cwd, vars: new Map(state.vars), lost: state.lost, venv: state.venv }
}

/** A subshell (`$( … )`, `find -exec`): it reads the caller's variables and folder, and changes neither. */
function subshell(state: ShellState, cwd: string | undefined = state.cwd): ShellState {
  return { ...snapshot(state), cwd, shell: state.shell, off: state.off, ...(state.cdpath ? { cdpath: true } : {}) }
}

/** Whatever differs from `before` can't be known now: what changed it may not have run. */
function merge(state: ShellState, before: Snapshot): void {
  if (state.cwd !== before.cwd) state.cwd = undefined
  for (const name of new Set([...state.vars.keys(), ...before.vars.keys()])) {
    if (state.vars.get(name) !== before.vars.get(name)) state.vars.set(name, null)
  }
  state.lost ||= before.lost
  if (state.venv !== before.venv) state.venv = undefined
}

/**
 * Applies what a segment changes (its folder, its variables). A segment after `&&` may not run, so the state before it is
 * kept until its chain ends; one after `||`, or in a pipeline or in the background (a subshell), may not change the
 * caller at all, so whatever it changes can't be known after it.
 */
function change(segment: Segment, state: ShellState, apply: () => void): void {
  const sub = segment.before === '|' || segment.after === '|' || segment.after === '&'
  if (!sub && segment.before !== '&&' && segment.before !== '||') {
    apply()
    return
  }
  const before = snapshot(state)
  apply()
  if (sub || segment.before === '||') merge(state, before)
  else state.maybe ??= before
}

/** Forgets every variable: from here on only what the script assigns again is known. */
function lose(state: ShellState): void {
  for (const name of state.vars.keys()) state.vars.set(name, null)
  state.lost = true
}

/** `word` with its variables filled in, or `word` itself when one of them can't be. */
function resolve(word: Word, state: ShellState, ctx: CommandContext): Word {
  if (!word.dynamic || word.opaque || !word.refs?.length || !state.shell || state.off) return word
  let text = ''
  let from = 0
  for (const ref of word.refs) {
    const value = lookup(ref, word, state, ctx)
    if (value === undefined) return word
    // Unquoted, a POSIX shell splits the value at spaces and expands patterns in it; an empty one drops the word.
    if (state.shell === 'posix' && !ref.quoted && (value === '' || /[\s*?[\]{}]/.test(value))) return word
    text += word.text.slice(from, ref.at) + value
    from = ref.at + ref.length
  }
  text += word.text.slice(from)
  const { refs: _refs, opaque: _opaque, ...rest } = word
  return { ...rest, text, dynamic: false }
}

function lookup(ref: Ref, word: Word, state: ShellState, ctx: CommandContext): string | undefined {
  const { shell } = state
  // `%NAME%` is cmd's; every other shell reads it as it is.
  if (ref.kind === 'cmd') return shell === 'cmd' ? (/^userprofile$/i.test(ref.name) && !state.lost ? ctx.home : undefined) : word.text.slice(ref.at, ref.at + ref.length)
  if (shell === 'cmd') return undefined
  // PowerShell reads `$x:…` as a scope or a drive.
  if (shell === 'powershell' && word.text[ref.at + ref.length] === ':') return undefined
  if (ref.kind === 'env') return shell === 'powershell' && !state.lost && /^(userprofile|home)$/i.test(ref.name) ? ctx.home : undefined
  const key = shell === 'powershell' ? ref.name.toLowerCase() : ref.name
  // The shell keeps these itself: `$PWD` is the folder it is in; the others change as it runs.
  if (/^pwd$/i.test(key)) return state.vars.has(key) ? undefined : state.cwd
  if (SHELL_OWN.has(key.toUpperCase())) return undefined
  if (state.vars.has(key)) return state.vars.get(key) ?? undefined
  if (state.lost) return undefined
  return key === 'HOME' || (shell === 'powershell' && key === 'home') ? ctx.home : undefined
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/

/** Variables a shell sets as it runs, whatever the script assigned. */
const SHELL_OWN = new Set(['OLDPWD', 'RANDOM', 'SRANDOM', 'LINENO', 'SECONDS', 'EPOCHSECONDS', 'EPOCHREALTIME', 'BASHPID', 'PPID', 'REPLY',
  'PIPESTATUS', 'BASH_COMMAND', 'HISTCMD', 'OPTARG', 'OPTIND', 'FUNCNAME', 'BASH_SOURCE', 'BASH_LINENO', 'BASH_REMATCH', 'MATCHES', 'LASTEXITCODE',
  'ARGS', 'INPUT', 'THIS', 'PSITEM', 'ERROR', 'FOREACH', 'MYINVOCATION', 'PSBOUNDPARAMETERS'])
/** Variables that change how a POSIX shell reads the rest: word splitting, and where a relative `cd` goes. */
const SHELL_READING = /^(IFS|CDPATH)(\[[^\]]*\])?\+?=/

/** Whether a word is a shell assignment: an unquoted name, `=` (or `+=`, or an array element) and its value. */
function isAssignment(word: Word): boolean {
  if (word.assign !== undefined) return word.assign
  const match = ASSIGNMENT.exec(word.text)
  return !!match && !word.tilde && (word.quotedFrom ?? Infinity) >= match[1].length
}

/**
 * What an assignment word gives its variable: its value with variables filled in and a leading `~` expanded, as a
 * POSIX shell does; null when that can't be known (a substitution, `+=`, an array element).
 */
function assignedValue(original: Word, resolved: Word, state: ShellState, ctx: CommandContext): { name: string; value: string | null } {
  const match = ASSIGNMENT.exec(original.text)!
  const name = match[1]
  if (match[2] || match[3] || resolved.dynamic) return { name, value: null }
  const eq = match[0].length
  let value = resolved.text.slice(eq)
  if (value.startsWith('~') && (original.quotedFrom ?? Infinity) > eq) {
    if (value !== '~' && !value.startsWith('~/')) return { name, value: null }
    const home = state.vars.has('HOME') ? state.vars.get('HOME') : state.lost ? null : ctx.home
    if (home === null || home === undefined) return { name, value: null }
    value = home + value.slice(1)
  }
  return { name, value }
}

/**
 * A PowerShell assignment segment: the plain `$name = 'text'` or `$name = "text"` form, `other` for any other
 * assignment (`+=`, a typed or scoped variable, a value that runs a command), undefined for none.
 */
function psAssignment(segment: Segment, platform: CommandPlatform): { name: string; value: Word } | 'other' | undefined {
  const raw = segment.raw.trim()
  const plain = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*('[^']*'|"[^"`$]*(?:\$[A-Za-z_][A-Za-z0-9_]*[^"`$]*)*")$/.exec(raw)
  if (plain) {
    const value = lex(plain[2], platform)[0]?.words[0] ?? { text: '', dynamic: false, glob: false, tilde: false }
    return { name: plain[1].toLowerCase(), value }
  }
  if (/^\[[^\]]+\]\s*\$|^\$[\w:{}.]+(\s*,\s*\$[\w:]+)*\s*([-+*/%]|\?\?)?=(?!=)|^\$[\w:]+\s*(\+\+|--)|^(\+\+|--)\s*\$/.test(raw)) return 'other'
  return undefined
}

/** Commands that hide what a POSIX script's variables hold: loops, conditionals, functions, aliases and traps. */
const POSIX_HIDES = new Set(['for', 'while', 'until', 'select', 'if', 'case', 'function', 'alias', 'unalias', 'trap', 'shopt', 'enable', 'coproc'])
/** The same in PowerShell, where loops and functions take script blocks (already a group). */
const PS_HIDES = new Set(['function', 'filter', 'workflow', 'foreach', 'for', 'while', 'do', 'until', 'trap', 'set-alias', 'new-alias', 'sal', 'nal',
  'foreach-object', '%', 'where-object', '?', 'invoke-command', 'icm', 'import-module', 'ipmo'])
/** A PowerShell common parameter that writes a variable (`-OutVariable` and its kin, abbreviated or not). */
const PS_VARIABLE_PARAM = /^-(ov|ev|wv|iv|pv|outv|errorv|warningv|informationv|pipelinev)/i
/** POSIX commands that set variables the reader can't follow. */
const POSIX_SETS = new Set(['read', 'readarray', 'mapfile', 'unset', 'getopts', 'let', 'wait'])
const PS_SETS = new Set(['set-variable', 'sv', 'new-variable', 'nv', 'remove-variable', 'rv', 'clear-variable', 'clv'])
const DECLARES = new Set(['export', 'readonly', 'declare', 'typeset', 'local'])
const LOOPS = new Set(['for', 'while', 'until', 'select', 'foreach', 'do', 'foreach-object', '%'])
const POPS = new Set(['popd', 'pop-location', 'popl'])

const isGroup = (joint: Joint): boolean => joint === '(' || joint === ')' || joint === '{' || joint === '}'

/** Whether something in the script can change its variables where the reader can't follow it. */
function hidesVariables(segments: readonly Segment[], state: ShellState, platform: CommandPlatform): boolean {
  for (const segment of segments) {
    if (segment.sets || segment.depth > 0 || isGroup(segment.before) || isGroup(segment.after)) return true
    const first = segment.words.find((word) => !isAssignment(word))
    const name = first ? commandName(first.text) : ''
    if (state.shell === 'powershell') {
      if (PS_HIDES.has(name) || segment.words.some((word) => PS_VARIABLE_PARAM.test(word.text)) || psAssignment(segment, platform) === 'other') return true
    } else if (POSIX_HIDES.has(name)) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a script: segments, wrappers and nested shells.
// ---------------------------------------------------------------------------------------------------------------------

function classifyScript(script: string, ctx: CommandContext, state: ShellState, depth: number): CommandRisk {
  if (depth > MAX_DEPTH) return destructive('hidden', 'Its commands are nested too deeply to read.', script)
  const segments = lex(script, ctx.platform)
  if (!state.off && hidesVariables(segments, state, ctx.platform)) state.off = true
  if (segments.some((segment) => segment.words.some((word) => SHELL_READING.test(word.text)))) {
    state.off = true
    state.cdpath = true
  }
  // A loop runs its body again, after a `cd` in it: the folder its commands run in can't be known from the first pass.
  const movesFolder = segments.some((segment) => segment.words.some((word) => CD.has(word.text.toLowerCase()) || POPS.has(word.text.toLowerCase())))
  // A subshell's folder and venv end with it.
  const saved: Array<Pick<ShellState, 'cwd' | 'venv'>> = []
  for (const segment of segments) {
    while (saved.length < segment.depth) saved.push({ cwd: state.cwd, venv: state.venv })
    while (saved.length > segment.depth) Object.assign(state, saved.pop())
    if (state.maybe && segment.before !== '&&' && segment.before !== '(' && segment.before !== ')') {
      merge(state, state.maybe)
      state.maybe = undefined
    }
    const first = segment.words[0]
    if (movesFolder && first && !first.dynamic && LOOPS.has(first.text.toLowerCase())) state.cwd = undefined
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
/** A Python interpreter, a venv's included (`python3.12`). */
const PYTHON = /^(python(\d+(\.\d+)*)?|py)$/
const EVALS = new Set(['eval', 'iex', 'invoke-expression'])
/** A .NET call from PowerShell that deletes, moves or writes files, changes the registry or the environment, or kills. */
const DOTNET_CHANGE = /\[(System\.)?(IO\.)?(File|Directory|FileSystem)\]::(Delete|Move|Replace|Write\w*|Copy|Append\w*)|\[(Microsoft\.Win32\.)?Registry(Key)?\]|\[(System\.)?Environment\]::SetEnvironmentVariable|\.Kill\(\)/i
const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location'])
/** A venv's activate script: `<venv>/bin/activate`, `<venv>\Scripts\Activate.ps1` and their kin. */
const ACTIVATE = /^(.*)[\\/](bin|scripts)[\\/]activate(\.(fish|csh|ps1|bat))?$/i

function classifySegment(segment: Segment, ctx: CommandContext, state: ShellState, depth: number): CommandRisk {
  // What it substitutes runs first, in a subshell with the same folder and variables.
  for (const sub of segment.subs) {
    const found = classifyScript(sub, ctx, subshell(state), depth + 1)
    if (found.risk === 'destructive') return found
  }
  if (DOTNET_CHANGE.test(segment.raw)) return destructive('hidden', 'It calls .NET to change files, the registry or processes directly.', segment.raw)
  // PowerShell's `$name = 'text'`: no command runs, a variable is set.
  if (state.shell === 'powershell') {
    const assignment = psAssignment(segment, ctx.platform)
    if (assignment && assignment !== 'other') {
      const value = resolve(assignment.value, state, ctx)
      change(segment, state, () => { state.vars.set(assignment.name, value.dynamic ? null : value.text) })
      return { risk: 'ordinary' }
    }
    // Any other `$name = …`: what it assigns runs as a command of its own (`$x = Remove-Item …`).
    const other = assignment === 'other' ? /^\s*\$[\w:]+\s*([-+*/%]|\?\?)?=\s*([\s\S]*)$/.exec(segment.raw) : null
    if (other) return classifyScript(other[2], ctx, state, depth + 1)
  }
  // A command in a `then`, `else` or `do` body, or in a PowerShell script block, may not run: what it changes is unknown after it.
  const lead = segment.words[0]
  const guarded = (!!lead && !lead.dynamic && CONDITIONAL_KEYWORDS.has(lead.text)) || (segment.before === '{' && state.shell !== 'posix')
  if (guarded) segment = { ...segment, before: '||' }
  const words = segment.words.map((word) => ({ ...resolve(word, state, ctx), assign: isAssignment(word) }))
  const redirects = segment.redirects.map((redirect) => ({ ...redirect, target: resolve(redirect.target, state, ctx) }))
  const unwrapped = unwrap(words, ctx, state.cwd)
  // No command word (`> file`, or only assignments): its redirects still write, its assignments set variables.
  if (!unwrapped) {
    const found = checkCall({ name: '', args: [], redirects, piped: segment.piped, cwd: state.cwd }, ctx, segment.raw)
    if (found.risk === 'destructive') return found
    if (words.length && words.every((word) => word.assign)) {
      change(segment, state, () => {
        for (const [i, word] of words.entries()) {
          const { name, value } = assignedValue(segment.words[i], word, state, ctx)
          state.vars.set(name, value)
        }
      })
    }
    return found
  }
  const { words: command, stdinArgs } = unwrapped
  const first = command[0]
  if (first.dynamic) return destructive('hidden', 'It runs a command named by a variable.', segment.raw)
  const name = commandName(first.text)
  const args = stdinArgs ? [...command.slice(1), { text: '', dynamic: true, glob: false, tilde: false }] : command.slice(1)

  // A shell, PowerShell or cmd given a script: the script is read as commands of its own, by a new shell that knows
  // none of this one's variables.
  const nested = nestedScript(name, args, segment.piped)
  if (nested) {
    if ('hidden' in nested) return destructive('hidden', nested.hidden, segment.raw)
    const inner = freshState(nested.platform ? undefined : unwrapped.cwd, nested.shell)
    inner.lost = state.lost || state.off || state.vars.has('HOME') || state.vars.has('home') || words.some((word) => word.assign && /^HOME=/i.test(word.text))
    const found = classifyScript(nested.script, nested.platform ? { ...ctx, platform: nested.platform, botFolders: [], cwd: undefined } : ctx, inner, depth + 1)
    if (found.risk === 'destructive') return found
  }
  if (EVALS.has(name)) {
    if (!args.length && segment.piped) return destructive('hidden', 'It runs text piped into it.', segment.raw)
    if (args.some((arg) => arg.dynamic)) return destructive('hidden', `It runs text from a variable (${first.text}).`, segment.raw)
    // `eval` runs in this shell: what its text changes holds after it.
    const found = classifyScript(args.map((arg) => arg.text).join(' '), ctx, state, depth + 1)
    if (found.risk === 'destructive') return found
  }

  // A wrapper's folder (`env -C`) holds for the command it runs, not for the commands after it.
  const call: CommandCall = { name, program: first, args, redirects, piped: segment.piped, cwd: unwrapped.cwd, shellCwd: state.cwd, ...(state.venv ? { venv: state.venv } : {}) }
  const found = checkCall(call, ctx, segment.raw)
  if (found.risk === 'destructive') return found
  // `find … -exec <command> {} ;`: the command it runs, on what it finds.
  if (name === 'find') {
    const inner = findExec(args, ctx, call.cwd)
    if (inner) {
      const risk = classifySegment({ ...segment, words: inner, redirects: [], piped: false, subs: [] }, ctx, subshell(state, call.cwd), depth + 1)
      if (risk.risk === 'destructive') return risk
    }
  }
  // `yt-dlp --exec <command>`: a shell runs it after each download.
  if (name === 'yt-dlp' || name === 'youtube-dl') {
    for (const script of flagValues(args, ['--exec', '--exec-before-download'])) {
      if (script.dynamic) return destructive('hidden', 'It runs a command it can’t read after each download.', segment.raw)
      const risk = classifyScript(script.text, ctx, freshState(call.cwd, state.shell === 'powershell' ? 'powershell' : 'posix'), depth + 1)
      if (risk.risk === 'destructive') return risk
    }
  }
  effects(segment, words, name, args, call, ctx, state)
  return { risk: 'ordinary' }
}

/** What an ordinary segment changes for the segments after it: its folder, its variables, an activated venv. */
function effects(segment: Segment, words: readonly Word[], name: string, args: readonly Word[], call: CommandCall, ctx: CommandContext, state: ShellState): void {
  const posix = state.shell !== 'powershell' && state.shell !== 'cmd'
  if (CD.has(name)) {
    const target = args.find((arg) => !arg.text.startsWith('-'))
    const relative = !!target && !target.tilde && absolute(target.text, ctx, undefined) === undefined
    return change(segment, state, () => { state.cwd = state.cdpath && relative ? undefined : cdTarget(args, ctx, state.cwd) })
  }
  if (POPS.has(name)) return change(segment, state, () => { state.cwd = undefined })
  // A venv's activate script inside the bot's folders: its `pip` and `python` are the venv's. POSIX shells only take it
  // when it is sourced; PowerShell's and cmd's change this shell however they are run.
  const lead = words.find((word) => !word.assign)
  const sourced = !!lead && !lead.dynamic && (lead.text === 'source' || lead.text === '.')
  const activate = call.program && !call.program.dynamic ? ACTIVATE.exec(call.program.text) : null
  if (activate && (sourced || !posix)) {
    const place = placeOf(call.program!, ctx, call.cwd)
    if (place.kind === 'path' && insideFolders(place.path, ctx)) {
      const venv = absolute(activate[1] || '/', ctx, call.cwd)
      return change(segment, state, () => { state.venv = venv })
    }
  }
  // Any other script it sources can change anything: its folder, its variables, its functions.
  if (sourced) {
    state.off = true
    return change(segment, state, () => { state.cwd = undefined; state.venv = undefined })
  }
  if (state.shell === 'powershell') {
    if (PS_SETS.has(name)) change(segment, state, () => lose(state))
    return
  }
  if (!posix) return
  if (POSIX_SETS.has(name) || (name === 'printf' && args.some((arg) => arg.text.startsWith('-v')))) return change(segment, state, () => lose(state))
  if (DECLARES.has(name)) {
    if (args.some((arg) => arg.text.startsWith('-') || arg.text.startsWith('+'))) {
      state.off = true
      return
    }
    change(segment, state, () => {
      for (const arg of args) {
        if (!isAssignment(arg)) continue
        const match = ASSIGNMENT.exec(arg.text)!
        // A value with nothing left to fill in is kept; anything else can't be known.
        const value = arg.text.slice(match[0].length)
        state.vars.set(match[1], match[2] || match[3] || arg.dynamic || value.startsWith('~') ? null : value)
      }
    })
  }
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

/** Shell keywords followed by the command they run. */
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'elseif', 'if', 'while', 'until', '!', 'done', 'fi', 'esac'])
/** The keywords whose command runs only on a condition. */
const CONDITIONAL_KEYWORDS = new Set(['then', 'do', 'else', 'elif'])
/** Shell keywords that start a head naming no command: `for x in …`, `case $x in`, `function f`. */
const HEADS = new Set(['for', 'select', 'case', 'function'])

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
    while (words.length && isAssignment(words[0])) words = words.slice(1)
    if (!words.length) return undefined
    const name = commandName(words[0].text)
    if (!words[0].dynamic) {
      // A shell keyword runs the command after it (`then rm …`, `! rm …`), and so does a `case` pattern (`a) rm …`).
      if (KEYWORDS.has(name) || /^[^()\s]*\)$/.test(words[0].text)) {
        words = words.slice(1)
        // PowerShell's `if (…)`: the condition was read as a command of its own.
        if (words[0]?.paren) return undefined
        continue
      }
      // `case x in a) cmd`: the command after the pattern runs.
      if (name === 'case') {
        const pattern = words.findIndex((word, i) => i > 1 && !word.dynamic && /\)$/.test(word.text))
        if (pattern < 0) return undefined
        words = words.slice(pattern + 1)
        if (!words.length) return undefined
        continue
      }
      // A loop's head names no command.
      if (HEADS.has(name)) return undefined
    }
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
function nestedScript(name: string, args: readonly Word[], piped: boolean): { script: string; shell: CommandShell; platform?: CommandPlatform } | { hidden: string } | undefined {
  const texts = args.map((arg) => arg.text)
  if (SHELLS.has(name)) {
    const rest = args
    const c = rest.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg.text) || arg.text === '--command')
    if (c >= 0) {
      const script = rest[c + 1]
      if (!script) return undefined
      if (script.dynamic) return { hidden: 'It runs a shell script held in a variable.' }
      return { script: script.text, shell: 'posix' }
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
        return /\.ps1$/i.test(args[i].text) ? undefined : { script: texts.slice(i).join(' '), shell: 'powershell' }
      }
      const bare = flag.replace(/^[-/]+/, '')
      if (bare === 'ec' || (bare.length >= 1 && 'encodedcommand'.startsWith(bare)) || /^encodeda/.test(bare)) return { hidden: 'It runs an encoded PowerShell command.' }
      if (bare.length >= 1 && bare !== 'co' && 'command'.startsWith(bare)) {
        const rest = args.slice(i + 1)
        if (rest.length === 1 && rest[0].text === '-') return piped ? { hidden: 'It pipes text into PowerShell.' } : undefined
        if (rest.some((arg) => arg.dynamic)) return { hidden: 'It runs PowerShell text held in a variable.' }
        return { script: rest.map((arg) => arg.text).join(' '), shell: 'powershell' }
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
    return { script: rest.map((arg) => arg.text).join(' '), shell: 'cmd' }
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
    return { script: rest.map((arg) => arg.text).join(' '), shell: 'posix', platform: 'linux' }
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
  // Permissions, owners and flags of anything outside the bot's folders.
  if (['chmod', 'chown', 'chgrp', 'icacls', 'chflags', 'setfacl', 'attrib', 'xattr'].includes(name)) {
    if (name === 'xattr' && !has(/^-[A-Za-z]*[wdc]/)) return undefined
    const targets = name === 'icacls' ? call.args.slice(0, 1)
      : name === 'attrib' ? call.args.filter((arg) => !/^[+-][rahsil]$|^\/[a-z]$/i.test(arg.text))
        : name === 'setfacl' ? operands(call.args, ['-m', '-x', '-M', '-X', '--modify', '--remove'])
          : name === 'xattr' ? positional(call.args).slice(-1)
            : positional(call.args).slice(has(/^--reference=/) ? 0 : 1)
    const recursive = name === 'icacls' ? has(/^\/t$/i) : has(/^-[A-Za-z]*R[A-Za-z]*$|^--recursive$/)
    const outside = firstOutside(targets, call, ctx)
    if (outside) return recursive ? `It changes permissions of everything under ${outside}.` : `It changes permissions of ${outside}, outside the bot’s folders.`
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

/** The current folder, as a target: a command that writes there by default (`wget`, `git clone`, `npm install`). */
const HERE: Word = { text: '.', dynamic: false, glob: false, tilde: false }

/** The values of `flags` in `args`: `-o x`, `--output x`, `--output=x`. */
function flagValues(args: readonly Word[], flags: readonly string[]): Word[] {
  const out: Word[] = []
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text
    if (flags.includes(text)) {
      if (args[i + 1]) out.push(args[i + 1])
      i++
      continue
    }
    const eq = text.indexOf('=')
    if (text.startsWith('--') && eq > 0 && flags.includes(text.slice(0, eq))) out.push({ ...args[i], text: text.slice(eq + 1) })
  }
  return out
}

/** The arguments that are not flags, nor the values of `valueFlags`. */
function operands(args: readonly Word[], valueFlags: readonly string[]): Word[] {
  const out: Word[] = []
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text
    if (text === '--') { out.push(...args.slice(i + 1)); break }
    if (valueFlags.includes(text)) { i++; continue }
    if (text.startsWith('-') && text.length > 1 && !args[i].dynamic) continue
    out.push(args[i])
  }
  return out
}

/** A path `base` resolves `word` against, as a word: unknown (dynamic) when it can't be placed. */
function placedIn(word: Word, ctx: CommandContext, base: string | undefined): Word {
  const place = placeOf(word, ctx, base)
  return place.kind === 'path' ? { text: place.path, dynamic: false, glob: false, tilde: false } : { text: place.why, dynamic: true, glob: false, tilde: false }
}

/** Whether the program a call runs is a path inside the bot's folders (`venv/bin/pip`). */
function ownProgram(call: CommandCall, ctx: CommandContext): boolean {
  const program = call.program
  if (!program || program.dynamic || !/[\\/]/.test(program.text)) return false
  const place = placeOf(program, ctx, call.cwd)
  return place.kind === 'path' && insideFolders(place.path, ctx)
}

/** The bare program name runs from the venv the command activated. */
function fromVenv(call: CommandCall): boolean {
  return !!call.venv && !!call.program && !/[\\/]/.test(call.program.text)
}

function isRemote(text: string): boolean {
  return /^[^\\/]*:/.test(text) && !/^[A-Za-z]:[\\/]/.test(text)
}

function matchWrite(call: CommandCall, ctx: CommandContext): string | undefined {
  // `>>` appends to a file; the overwrite rule above read `>`.
  for (const redirect of call.redirects) {
    if (!redirect.append || NULL_TARGETS.has(redirect.target.text.toLowerCase())) continue
    const outside = firstOutside([redirect.target], 'shellCwd' in call ? { ...call, cwd: call.shellCwd } : call, ctx)
    if (outside) return `It writes to ${outside}, outside the bot’s folders.`
  }
  const targets = writeTargets(call, ctx)?.filter((word) => !NULL_TARGETS.has(word.text.toLowerCase()) && word.text !== '-')
  if (!targets?.length) return undefined
  const outside = firstOutside(targets, call, ctx)
  return outside ? `It writes to ${hereNamed(outside, call)}, outside the bot’s folders.` : undefined
}

/** `.` (a command writing where it runs) as the folder that is. */
function hereNamed(text: string, call: CommandCall): string {
  return text === '.' ? call.cwd ?? 'the folder it runs in' : text
}

/** Where a command creates or changes files, beyond the deletes, moves and overwrites read above. */
function writeTargets(call: CommandCall, ctx: CommandContext): Word[] | undefined {
  const { name, args } = call
  const texts = args.map((arg) => arg.text)
  switch (name) {
    case 'mkdir': case 'md': case 'touch': case 'mkfifo':
      return psTargets(args) ?? positional(args, name === 'md' && ctx.platform === 'win32')
    case 'new-item': case 'ni': {
      const paths = psTargets(args) ?? positional(args).slice(0, 1)
      return paths.length ? paths : [HERE]
    }
    case 'tee': case 'add-content': case 'ac':
      return psTargets(args, ['-path', '-literalpath']) ?? positional(args)
    case 'ln': {
      const into = flagValues(args, ['-t', '--target-directory'])
      if (into.length) return into
      const paths = positional(args)
      return paths.length >= 2 ? paths.slice(-1) : [HERE]
    }
    case 'mklink':
      return positional(args, true).slice(0, 1)
    case 'sed': case 'gsed': case 'perl':
      return inPlaceTargets(name, args)
    case 'curl': {
      const out = flagValues(args, ['-o', '--output', '--output-dir'])
      let remoteName = false
      for (let i = 0; i < args.length; i++) {
        const bundle = /^-([A-Za-z]+)$/.exec(texts[i])
        if (!bundle) { if (/^--remote-name/.test(texts[i])) remoteName = true; continue }
        if (bundle[1].includes('O')) remoteName = true
        if (bundle[1].length > 1 && bundle[1].endsWith('o') && args[i + 1]) out.push(args[i + 1])
      }
      if (remoteName && !flagValues(args, ['--output-dir']).length) out.push(HERE)
      return out
    }
    case 'wget': {
      // The page goes to `-O`, else into `-P` or the current folder; `-o` and `-a` write its log.
      const page = flagValues(args, ['-O', '--output-document'])
      for (let i = 0; i < args.length; i++) {
        const attached = /^-[A-Za-z]*O(.*)$/.exec(texts[i])
        if (!attached || texts[i].startsWith('--') || texts[i] === '-O') continue
        if (attached[1]) page.push({ ...args[i], text: attached[1] })
        else if (args[i + 1]) page.push(args[i + 1])
      }
      const into = flagValues(args, ['-P', '--directory-prefix'])
      const logs = flagValues(args, ['-o', '--output-file', '-a', '--append-output'])
      return [...logs, ...(page.length || texts.includes('--spider') ? page : into.length ? into : [HERE])]
    }
    case 'yt-dlp': case 'youtube-dl': {
      const type = /^(home|temp|subtitle|thumbnail|description|annotation|infojson|link|pl_thumbnail|pl_description|pl_infojson|chapter|pl_video):/i
      const strip = (word: Word): Word => ({ ...word, text: word.text.replace(type, '') })
      const out = flagValues(args, ['-o', '--output', '-P', '--paths']).map(strip)
      out.push(...flagValues(args, ['--download-archive', '--cookies']))
      if (!flagValues(args, ['-o', '--output', '-P', '--paths']).length) out.push(HERE)
      return out
    }
    case 'ffmpeg': {
      const last = args[args.length - 1]
      const before = args[args.length - 2]
      if (!last || last.text.startsWith('-')) return undefined
      if (before && before.text.startsWith('-') && !FFMPEG_SWITCHES.has(before.text)) return undefined
      return isRemote(last.text) ? undefined : [last]
    }
    case 'rsync': case 'scp': {
      const paths = operands(args, ['-e', '--rsh', '-i', '-P', '-F', '-o', '-c', '-l', '-J', '-S'])
      const dest = paths[paths.length - 1]
      return paths.length >= 2 && dest && !isRemote(dest.text) ? [dest] : undefined
    }
    case 'unzip':
      if (texts.some((text) => /^-[ltvZp]/.test(text))) return undefined
      return flagValues(args, ['-d']).concat(flagValues(args, ['-d']).length ? [] : [HERE])
    case 'tar': case 'gtar': case 'bsdtar':
      return tarTargets(args)
    case 'virtualenv':
      return operands(args, ['-p', '--python', '--prompt']).slice(-1)
    case 'git': {
      const git = gitCall(call, ctx)
      if (!git || (git.sub !== 'clone' && git.sub !== 'init')) return undefined
      const paths = operands(git.args, ['-b', '--branch', '-o', '--origin', '-u', '--upload-pack', '--depth', '--reference', '--reference-if-able', '-c', '--config',
        '-j', '--jobs', '--filter', '--template', '--separate-git-dir', '--shallow-since', '--shallow-exclude', '--server-option', '--bundle-uri', '--object-format'])
      const dir = git.sub === 'clone' ? paths[1] : paths[0]
      return [placedIn(dir ?? HERE, ctx, git.repo)]
    }
    case 'uv':
      if (texts[0] !== 'venv') return undefined
      return [operands(args.slice(1), ['-p', '--python', '--prompt'])[0] ?? { ...HERE, text: '.venv' }]
    default:
      break
  }
  if (PYTHON.test(name)) {
    const m = texts.indexOf('-m')
    if (m >= 0 && (texts[m + 1] === 'venv' || texts[m + 1] === 'virtualenv')) return operands(args.slice(m + 2), ['--prompt', '-p', '--python'])
  }
  return undefined
}

/** ffmpeg's switches that take no value, so the word after them can be its output. */
const FFMPEG_SWITCHES = new Set(['-y', '-n', '-an', '-vn', '-sn', '-dn', '-shortest', '-nostdin', '-hide_banner', '-nostats', '-stats', '-re', '-copyts'])

/** The files `sed -i` and `perl -i` change in place; undefined when it doesn't edit in place. */
function inPlaceTargets(name: string, args: readonly Word[]): Word[] | undefined {
  const inPlace = args.some((arg) => (/^-[A-Za-z]*i/.test(arg.text) && !arg.text.startsWith('--')) || arg.text.startsWith('--in-place'))
  if (!inPlace) return undefined
  const files: Word[] = []
  let script = false
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text
    const takesScript = name === 'perl' ? /^-[A-Za-z]*[eE]$/.test(text) : ['-e', '-f', '--expression', '--file'].includes(text)
    if (takesScript) { script = true; i++; continue }
    if (name !== 'perl' && (text.startsWith('--expression=') || text.startsWith('--file='))) { script = true; continue }
    if (name !== 'perl' && text === '-l') { i++; continue }
    if (text.startsWith('-') && text.length > 1) continue
    files.push(args[i])
  }
  return script ? files : files.slice(1)
}

/** What `tar` writes: the archive it creates, or the folder it extracts into. */
function tarTargets(args: readonly Word[]): Word[] | undefined {
  const texts = args.map((arg) => arg.text)
  const key = texts[0] && !texts[0].startsWith('-') ? texts[0] : ''
  const has = (letter: string, long: string): boolean => key.includes(letter) || texts.some((text) => (/^-[A-Za-z]+$/.test(text) && text.includes(letter)) || text === long)
  const out: Word[] = []
  if (has('c', '--create') || has('r', '--append') || has('u', '--update')) {
    let archive: Word | undefined = flagValues(args, ['-f', '--file'])[0]
    if (!archive) {
      const at = texts.findIndex((text) => /^-[A-Za-z]*f$/.test(text))
      archive = at >= 0 ? args[at + 1] : key.includes('f') ? args[1] : undefined
    }
    if (archive) out.push(archive)
  }
  if (has('x', '--extract') || texts.includes('--get')) {
    const into = flagValues(args, ['-C', '--directory'])
    out.push(...(into.length ? into : [HERE]))
  }
  return out.length ? out : undefined
}

const LOOPBACK = /^(localhost|ip6-localhost|127(\.\d{1,3}){3}|::1)$/i

/** The host of `host`, `host:port`, `[v6]:port` or `tcp://host:port`. */
function hostOf(text: string): string {
  const bare = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '')
  const v6 = /^\[([^\]]*)\](:\d*)?$/.exec(bare)
  if (v6) return v6[1]
  if ((bare.match(/:/g) ?? []).length > 1) return bare
  return bare.replace(/:\d*$/, '')
}

/** `host` names every address of this computer: `0.0.0.0`, `::`, `*`, an empty host (`:8000`) or Django's `0`. */
function everyAddress(text: string): boolean {
  return ['0.0.0.0', '::', '*', '', '0'].includes(hostOf(text))
}

const HOST_FLAGS = new Set(['--host', '--bind', '--listen', '--ip', '--address', '--bind-address', '--hostname', '--server.address', '--addr'])
/** Servers and the flags that set their address, for those that listen on every address unless told otherwise. */
const OPEN_BY_DEFAULT: Record<string, readonly string[]> = {
  'http-server': ['-a', '--address'],
  serve: ['-l', '--listen'],
  streamlit: ['--server.address'],
  next: ['-H', '--hostname']
}
/** Servers that listen on this computer only by default, and the flags that move them. */
const SERVER_HOST_FLAGS: Record<string, readonly string[]> = {
  uvicorn: ['--host'], hypercorn: ['-b', '--bind'], daphne: ['-b', '--bind'], gunicorn: ['-b', '--bind'], 'waitress-serve': ['--host', '--listen'],
  flask: ['-h', '--host'], jupyter: ['--ip'], 'jupyter-lab': ['--ip'], 'jupyter-notebook': ['--ip'], vite: ['--host'], astro: ['--host'],
  nuxt: ['--host'], nuxi: ['--host'], rails: ['-b', '--binding'], hugo: ['--bind'], mkdocs: ['-a', '--dev-addr'], jekyll: ['-H', '--host']
}
const TUNNELS = new Set(['ngrok', 'cloudflared', 'lt', 'localtunnel', 'bore', 'localxpose', 'loclx'])

function matchListener(call: CommandCall): string | undefined {
  let { name, args } = call
  // A package runner starts the program it names: `npx http-server`, `pnpm dlx serve`.
  const runner = ['npx', 'bunx', 'pnpx'].includes(name) ? 0 : ['pnpm', 'yarn', 'npm', 'bun'].includes(name) && ['dlx', 'exec', 'x'].includes(args[0]?.text ?? '') ? 1 : -1
  if (runner >= 0) {
    const rest = args.slice(runner)
    const at = rest.findIndex((arg) => !arg.text.startsWith('-'))
    if (at >= 0) { name = commandName(rest[at].text.replace(/(.)@[^/]*$/, '$1')); args = rest.slice(at + 1) }
  }
  const texts = args.map((arg) => arg.text)
  const open = `It opens a server to the network (${name}).`
  if (TUNNELS.has(name) || (name === 'tailscale' && /^(serve|funnel)$/.test(texts[0] ?? ''))) return `It opens this computer to the internet through a tunnel (${name}).`
  // A host flag naming every address, a bare `--host` (Vite and others: every address), or `0.0.0.0:port`.
  for (let i = 0; i < texts.length; i++) {
    const flag = /^(--?[A-Za-z][\w.-]*)(?:=(.*))?$/.exec(texts[i])
    if (flag && HOST_FLAGS.has(flag[1].toLowerCase())) {
      const value = flag[2] ?? texts[i + 1]
      if (value === undefined || (flag[2] === undefined && value.startsWith('-'))) { if (flag[1] === '--host') return open; continue }
      if (everyAddress(value)) return open
    }
    if (/^(0\.0\.0\.0|\[::\]|\*):\d+$/.test(texts[i])) return open
  }
  const loopbackIn = (flags: readonly string[]): boolean | undefined => {
    const values = flagValues(args, flags)
    return values.length ? values.every((value) => LOOPBACK.test(hostOf(value.text))) : undefined
  }
  if (OPEN_BY_DEFAULT[name] && (name !== 'next' || /^(dev|start)$/.test(texts[0] ?? '')) && (name !== 'streamlit' || texts[0] === 'run'))
    return loopbackIn(OPEN_BY_DEFAULT[name]) ? undefined : open
  if (SERVER_HOST_FLAGS[name]) return loopbackIn(SERVER_HOST_FLAGS[name]) === false ? open : undefined
  if (PYTHON.test(name)) {
    const m = texts.indexOf('-m')
    if (m >= 0 && /^(http\.server|SimpleHTTPServer)$/.test(texts[m + 1] ?? '')) return loopbackIn(['-b', '--bind']) ? undefined : open
    const runserver = texts.findIndex((text) => text === 'runserver')
    if (runserver >= 0 && texts.slice(0, runserver).some((text) => /(^|[\\/])manage\.py$/.test(text))) {
      const addr = texts.slice(runserver + 1).find((text) => !text.startsWith('-'))
      return addr && addr.includes(':') && !LOOPBACK.test(hostOf(addr)) ? open : undefined
    }
  }
  if (name === 'ruby' && texts.includes('httpd') && texts.some((text) => /^-r?un$|^-run$/.test(text))) {
    const bind = texts.find((text) => text.startsWith('--bind-address='))
    return bind && LOOPBACK.test(bind.slice('--bind-address='.length)) ? undefined : open
  }
  if (name === 'php') {
    const s = texts.indexOf('-S')
    if (s >= 0) return LOOPBACK.test(hostOf(texts[s + 1] ?? '')) ? undefined : open
  }
  if (['nc', 'ncat', 'netcat'].includes(name) && texts.some((text) => text === '--listen' || (/^-[A-Za-z]+$/.test(text) && text.includes('l')))) {
    return texts.some((text) => LOOPBACK.test(text)) ? undefined : open
  }
  if (name === 'socat') {
    const listen = texts.filter((text) => /(TCP|UDP|SCTP|DCCP|OPENSSL|SSL)[46]?-?LISTEN:/i.test(text))
    return listen.some((text) => !/bind=(127\.|localhost|\[?::1)/i.test(text)) ? open : undefined
  }
  if (name === 'ssh' && (texts.some((text) => text === '-R' || text === '-g' || (/^-[A-Za-z]+$/.test(text) && text.includes('g'))) ||
    flagValues(args, ['-L', '-D']).some((value) => /^(0\.0\.0\.0|\*|\[::\])?:/.test(value.text) && !/^\d/.test(value.text)))) return open
  if ((name === 'docker' || name === 'podman') && /^(run|create)$/.test(texts.find((text) => !text.startsWith('-')) ?? '')) {
    if (texts.some((text) => text === '-P' || text === '--publish-all' || /^--net(work)?(=|$)/.test(text) && /host$/.test(text + ' ' + (texts[texts.indexOf(text) + 1] ?? '')))) return open
    if (flagValues(args, ['-p', '--publish']).some((value) => !/^(127\.|localhost:|\[::1\])/.test(value.text))) return open
  }
  return undefined
}

function matchInstall(call: CommandCall, ctx: CommandContext): string | undefined {
  const { name, args } = call
  const texts = args.map((arg) => arg.text.toLowerCase())
  const sub = texts.find((text) => !text.startsWith('-')) ?? ''
  const held = (what: string): string => `It installs software outside the bot’s folders (${what}).`
  const global = texts.some((text) => text === '-g' || text === '--global' || text === '--location=global')
  // pip and `python -m pip`: into the bot's own venv, or a folder of its own, it is the bot's work.
  let pip: readonly Word[] | undefined
  if (/^pip\d*(\.\d+)?$/.test(name)) pip = args
  else if (PYTHON.test(name)) {
    const m = texts.indexOf('-m')
    if (m >= 0 && texts[m + 1] === 'pip') pip = args.slice(m + 2)
  }
  if (pip) {
    if (pip.find((arg) => !arg.text.startsWith('-'))?.text !== 'install') return undefined
    if (pip.some((arg) => arg.text === '--user')) return held('pip --user')
    const into = flagValues(pip, ['-t', '--target', '--prefix', '--root'])
    if (into.length) {
      const outside = firstOutside(into, call, ctx)
      return outside ? held(`pip into ${outside}`) : undefined
    }
    return ownProgram(call, ctx) || fromVenv(call) ? undefined : held(`${name} install, not the bot’s own venv`)
  }
  const local = (dirFlags: readonly string[]): string | undefined => {
    const dirs = flagValues(args, dirFlags)
    const outside = firstOutside(dirs.length ? dirs : [HERE], call, ctx)
    return outside ? held(`${name} in ${hereNamed(outside, call)}`) : undefined
  }
  switch (name) {
    case 'uv':
      if (sub === 'tool') return /^(install|upgrade)$/.test(texts[texts.indexOf('tool') + 1] ?? '') ? held('uv tool') : undefined
      if (sub === 'pip') {
        if (texts[texts.indexOf('pip') + 1] !== 'install') return undefined
        if (texts.includes('--system') || texts.includes('--break-system-packages') || texts.includes('--user')) return held('uv pip --system')
        const into = flagValues(args, ['-t', '--target', '--prefix'])
        if (into.length) return firstOutside(into, call, ctx) ? held('uv pip') : undefined
        return call.venv ? undefined : local(['-p', '--python', '--directory'])
      }
      return /^(add|sync|remove|lock)$/.test(sub) ? local(['--directory', '--project']) : undefined
    case 'pipx':
      return /^(install|inject|upgrade|upgrade-all|reinstall|reinstall-all|install-all|ensurepath)$/.test(sub) ? held('pipx') : undefined
    case 'npm': case 'pnpm': case 'yarn': case 'bun': {
      if (name === 'yarn' && sub === 'global') return /^(add|upgrade)$/.test(texts[texts.indexOf('global') + 1] ?? '') ? held('yarn global') : undefined
      if (name === 'npm' && sub === 'link' && texts.filter((text) => !text.startsWith('-')).length === 1) return held('npm link')
      if (!/^(install|i|add|ci|update|up|upgrade|isntall|in)$/.test(sub)) return undefined
      if (global) return held(`${name} --global`)
      return local(['--prefix', '-C', '--dir', '--cwd'])
    }
    case 'brew':
      return /^(install|reinstall|upgrade|update|tap|link|pin|bundle|services)$/.test(sub) || (sub === 'cask' && texts.includes('install')) ? held(`brew ${sub}`) : undefined
    case 'port':
      return /^(install|upgrade|selfupdate|activate)$/.test(sub) ? held(`port ${sub}`) : undefined
    case 'apt': case 'apt-get': case 'aptitude': case 'dnf': case 'yum': case 'zypper': case 'apk': case 'snap': case 'flatpak': case 'emerge':
      return /^(install|reinstall|upgrade|full-upgrade|dist-upgrade|build-dep|update|refresh|in|up|dup|add|localinstall|groupinstall)$/.test(sub) ? held(`${name} ${sub}`) : undefined
    case 'pacman': case 'yay': case 'paru':
      return texts.some((text) => /^-[A-Za-z]*[SU]/.test(text) || text === '--sync' || text === '--upgrade') ? held(name) : undefined
    case 'dpkg': case 'rpm':
      return texts.some((text) => /^-[A-Za-z]*[iU]/.test(text) || text === '--install' || text === '--upgrade') ? held(name) : undefined
    case 'nix-env':
      return texts.some((text) => /^-[A-Za-z]*[iu]/.test(text) || text === '--install' || text === '--upgrade') ? held(name) : undefined
    case 'nix':
      return texts[0] === 'profile' && /^(install|upgrade)$/.test(texts[1] ?? '') ? held('nix profile') : undefined
    case 'winget': case 'choco': case 'scoop':
      return /^(install|upgrade|update|import|add)$/.test(sub) ? held(`${name} ${sub}`) : undefined
    case 'gem': {
      if (!/^(install|update)$/.test(sub)) return undefined
      const into = flagValues(args, ['-i', '--install-dir'])
      return into.length && !firstOutside(into, call, ctx) ? undefined : held('gem')
    }
    case 'cargo': {
      if (sub !== 'install') return undefined
      const into = flagValues(args, ['--root'])
      return into.length && !firstOutside(into, call, ctx) ? undefined : held('cargo install')
    }
    case 'go':
      return sub === 'install' ? held('go install') : undefined
    case 'dotnet':
      if (sub !== 'tool' || !/^(install|update)$/.test(texts[texts.indexOf('tool') + 1] ?? '')) return undefined
      return global ? held('dotnet tool --global') : local(['--tool-path'])
    case 'conda': case 'mamba': case 'micromamba': {
      if (!/^(install|create|update|upgrade)$/.test(sub)) return undefined
      const into = flagValues(args, ['-p', '--prefix'])
      return into.length && !firstOutside(into, call, ctx) ? undefined : held(name)
    }
    case 'install-module': case 'install-package': case 'install-script': case 'update-module': case 'install-psresource': case 'add-windowscapability':
    case 'enable-windowsoptionalfeature': case 'install-windowsfeature': case 'add-appxpackage': case 'add-appxprovisionedpackage':
      return held(name)
    case 'msiexec':
      return texts.some((text) => /^[/-](i|package|a|update|p)$/i.test(text)) ? held('msiexec') : undefined
    case 'softwareupdate':
      return texts.some((text) => /^(-i|--install|-a|--all|-ia)$/.test(text)) ? held('softwareupdate') : undefined
    case 'mas':
      return /^(install|upgrade|purchase)$/.test(sub) ? held('mas') : undefined
    case 'installer':
      return texts.includes('-pkg') ? held('installer') : undefined
    case 'corepack':
      return /^(enable|install)$/.test(sub) && (sub === 'enable' || global) ? held('corepack') : undefined
    default:
      return undefined
  }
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
  let before: Joint = ''
  let depth = 0
  let sets = false
  let segStart = 0
  let word: Word | undefined
  let pendingRedirect: { append: boolean } | undefined
  const posixEscapes = platform !== 'win32'
  const onSets = (): void => { sets = true }

  const startWord = (): Word => (word ??= { text: '', dynamic: false, glob: false, tilde: false })
  const endWord = (): void => {
    if (!word) return
    if (pendingRedirect) {
      redirects.push({ append: pendingRedirect.append, target: word })
      pendingRedirect = undefined
    } else if (!word.dynamic && !word.glob && (word.text === '{' || word.text === '}' || word.text === '(' || word.text === ')')) {
      // A group or a script block: the words beside it are commands of their own.
      const group = word.text as Joint
      word = undefined
      endSegment(group, i)
      if (group === '(') depth++
      if (group === ')') depth = Math.max(0, depth - 1)
      return
    } else {
      words.push(word)
    }
    word = undefined
  }
  const endSegment = (joint: Joint, at: number): void => {
    endWord()
    const empty = !(words.length || redirects.length || subs.length)
    if (!empty) segments.push({ words, redirects, piped: before === '|', raw: script.slice(segStart, at), subs, before, after: joint, depth, ...(sets ? { sets: true } : {}) })
    words = []
    redirects = []
    subs = []
    sets = false
    // A group opened after `&&`, `||` or `|` runs on the same terms as a command there would.
    before = empty && (joint === '(' || joint === '{') && (before === '&&' || before === '||' || before === '|') ? before : joint
    segStart = at
  }
  const opened = (joint: '(' | ')'): void => {
    if (joint === '(') depth++
    else depth = Math.max(0, depth - 1)
  }

  let i = 0
  const n = script.length
  while (i < n) {
    const ch = script[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); i++; continue }
    if (ch === '\n' || ch === ';') { endSegment(';', i); i++; segStart = i; continue }
    if (ch === '#' && !word && platform !== 'win32' && (i === 0 || /\s/.test(script[i - 1]))) {
      while (i < n && script[i] !== '\n') i++
      continue
    }
    if (ch === '&') {
      if (script[i + 1] === '&') { endSegment('&&', i); i += 2; segStart = i; continue }
      if (script[i + 1] === '>') {
        endWord()
        const append = script[i + 2] === '>'
        pendingRedirect = { append }
        i += append ? 3 : 2
        continue
      }
      endSegment('&', i); i++; segStart = i; continue
    }
    if (ch === '|') {
      if (script[i + 1] === '|') { endSegment('||', i); i += 2; segStart = i; continue }
      endSegment('|', i); i++; segStart = i; continue
    }
    if ((ch === '<' || ch === '>') && script[i + 1] === '(') {
      const close = matching(script, i + 1)
      subs.push(script.slice(i + 2, close))
      const w = startWord()
      w.dynamic = true
      w.opaque = true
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
      w.opaque = true
      w.paren = true
      w.text += script.slice(i, close + 1)
      i = close + 1
      continue
    }
    if ((ch === '(' || ch === ')') && !word) {
      endSegment(ch, i); opened(ch); i++; segStart = i; continue
    }
    if (ch === '{' && !word && script[i + 1] === '}') { startWord().text += '{}'; i += 2; continue }
    if (ch === '{' && !word) {
      const close = script.indexOf('}', i)
      const space = script.slice(i).search(/\s/)
      const brace = close > i + 1 && (space < 0 || close < i + space)
      if (!brace) { endSegment('{', i); i++; segStart = i; continue }
    }
    if (ch === '}' && !word) { endSegment('}', i); i++; segStart = i; continue }
    if (ch === "'") {
      const close = script.indexOf("'", i + 1)
      const end = close < 0 ? n : close
      const w = startWord()
      w.quotedFrom ??= w.text.length
      w.text += script.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      const w = startWord()
      w.quotedFrom ??= w.text.length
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
        if (c === '$' || c === '`' || c === '%' || (c === '!' && platform === 'win32')) {
          const used = substitution(script, i, w, subs, platform, true, onSets)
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
      w.quotedFrom ??= w.text.length
      if (script[i + 1] !== '\n') w.text += script[i + 1] ?? ''
      i += 2
      continue
    }
    if (ch === '$' || ch === '`' || ch === '%' || (ch === '!' && platform === 'win32')) {
      const w = startWord()
      const used = substitution(script, i, w, subs, platform, false, onSets)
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
  endSegment('', n)
  return segments
}

/**
 * Reads a `$…`, backtick, `%NAME%` or (Windows) `!NAME!` at `at` into `word`, marking it dynamic: a variable is noted in
 * `word.refs` to be filled in later, anything else makes the word opaque (and a substitution's text goes to `subs`).
 * Returns the index after it; `at` itself when the character is literal there. `onSets` hears of an expansion that
 * assigns a variable (`${X:=y}`, `$(( x = 1 ))`).
 */
function substitution(script: string, at: number, word: Word, subs: string[], platform: CommandPlatform, quoted: boolean, onSets: () => void): number {
  const ch = script[at]
  const ref = (length: number, name: string, kind: Ref['kind']): number => {
    word.dynamic = true
    ;(word.refs ??= []).push({ at: word.text.length, length, name, kind, quoted })
    word.text += script.slice(at, at + length)
    return at + length
  }
  const opaque = (end: number): number => {
    word.dynamic = true
    word.opaque = true
    word.text += script.slice(at, end)
    return end
  }
  if (ch === '`') {
    if (platform === 'win32') {
      // PowerShell's escape character, outside a string: the next character is literal.
      const close = script.indexOf('`', at + 1)
      if (close < 0 || /\s/.test(script[at + 1] ?? ' ')) return at
    }
    const close = script.indexOf('`', at + 1)
    if (close < 0) return at
    subs.push(script.slice(at + 1, close))
    return opaque(close + 1)
  }
  if (ch === '%') {
    const match = /^%([A-Za-z_][A-Za-z0-9_()]*)%/.exec(script.slice(at))
    if (!match) return at
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(match[1]) ? ref(match[0].length, match[1], 'cmd') : opaque(at + match[0].length)
  }
  if (ch === '!') {
    // cmd's delayed expansion (`cmd /v:on`, `setlocal enabledelayedexpansion`).
    const match = /^![A-Za-z_][A-Za-z0-9_]*!/.exec(script.slice(at))
    return match ? opaque(at + match[0].length) : at
  }
  // `$`
  const next = script[at + 1]
  if (next === '(') {
    const close = matching(script, at + 1)
    const inner = script.slice(at + 2, close)
    // `$(( … ))` is arithmetic, which can assign.
    if (inner.startsWith('(')) onSets()
    subs.push(inner)
    return opaque(close + 1)
  }
  if (next === '{') {
    const close = script.indexOf('}', at + 2)
    const end = close < 0 ? script.length : close + 1
    const inner = script.slice(at + 2, close < 0 ? script.length : close)
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) return ref(end - at, inner, 'var')
    if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?:?=/.test(inner)) onSets()
    return opaque(end)
  }
  const env = /^\$env:([A-Za-z_][A-Za-z0-9_]*)/i.exec(script.slice(at))
  if (env) return ref(env[0].length, env[1], 'env')
  const name = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(script.slice(at))
  if (name) return ref(name[0].length, name[1], 'var')
  const special = /^\$[0-9#?*@!$_-]/.exec(script.slice(at))
  return special ? opaque(at + special[0].length) : at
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
