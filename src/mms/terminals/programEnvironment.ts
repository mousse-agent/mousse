import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { withoutForeignAppImageMounts } from '../../cli/appImageMounts'

/** Variables a running Claude Code session sets for the commands it starts. */
export const CLAUDE_SESSION_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_INVOKED_SKILLS',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION'
]

/** How a Claude Code session was handed its sign-in: good for that session alone. */
const SESSION_SIGN_IN = [
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR'
]
/** What an AppImage tells the program inside it about itself. */
const APP_IMAGE = ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']
/** What describes the program that started Mousse (a shell, its terminal window, npm), not the person's setup. */
const STARTER = ['INIT_CWD', 'SHLVL', 'OLDPWD', '_', 'CHROME_DESKTOP', 'ORIGINAL_XDG_CURRENT_DESKTOP', 'AI_AGENT']
/** What the agent library sets on Mousse itself when it loads (compared in capitals). */
const AGENT_LIBRARY = ['NODEFAULTCURRENTDIRECTORYINEXEPATH']
/** The terminal window Mousse was started from, if any: a program reads these to decide what its own terminal can do. */
const OTHER_TERMINAL = [
  'TERM', 'COLORTERM', 'COLORFGBG', 'TERMINFO', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID', 'LC_TERMINAL', 'LC_TERMINAL_VERSION',
  'VTE_VERSION', 'WINDOWID', 'TMUX', 'TMUX_PANE', 'STY', 'WT_SESSION', 'WT_PROFILE_ID'
]
const DROPPED = new Set([...CLAUDE_SESSION_MARKERS, ...SESSION_SIGN_IN, ...APP_IMAGE, ...STARTER, ...AGENT_LIBRARY, ...OTHER_TERMINAL])
const DROPPED_PREFIX = /^(?:VSCODE_|ELECTRON_|MOUSSE_|npm_|ITERM_|KITTY_|KONSOLE_|WEZTERM_|GHOSTTY_|ALACRITTY_)/iu

/**
 * The environment of a program the person runs from Mousse as their own (a terminal's shell, an editor): theirs, as the
 * system's own terminal would give it, without what Mousse, its packaging or the program that started Mousse added.
 * `MOUSSE_HOME` stays when it names another home than the usual one, so `mousse` typed there reaches this Mousse.
 */
export function programEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const { APPDIR: _ownMount, ...rest } = source
  const fromVsCode = Object.keys(rest).some((name) => /^VSCODE_/iu.test(name))
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries({ ...rest, ...withoutForeignAppImageMounts(rest) })) {
    if (value === undefined || DROPPED.has(name.toUpperCase()) || DROPPED_PREFIX.test(name)) continue
    // Node options that came with VS Code's variables are its debugger's; the person's own stay.
    if (name.toUpperCase() === 'NODE_OPTIONS' && fromVsCode) continue
    env[name] = value
  }
  const home = source.MOUSSE_HOME
  if (home && resolve(home) !== join(homedir(), '.mousse')) env.MOUSSE_HOME = home
  return env
}
