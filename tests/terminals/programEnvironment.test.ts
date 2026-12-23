import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { programEnvironment } from '../../src/mms/terminals/programEnvironment'

describe('the environment a program of the person starts with', () => {
  it('keeps the person\'s own variables, the display among them, and leaves out what Mousse and its starter set', () => {
    const own = {
      PATH: '/usr/bin', HOME: '/home/me', LANG: 'en_IN.UTF-8', SSH_AUTH_SOCK: '/run/ssh', EDITOR: 'vim',
      // Claude Code reads a copied picture from the clipboard through these.
      DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000',
      // Settings of Claude Code itself, not marks of a session it runs in.
      ANTHROPIC_API_KEY: 'key', CLAUDE_CONFIG_DIR: '/home/me/.claude'
    }
    expect(programEnvironment({
      ...own,
      CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'secret', CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR: '3',
      CLAUDE_CODE_CHILD_NOTES_DIR: '/x', NoDefaultCurrentDirectoryInExePath: '1',
      ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1',
      MOUSSE_VERSION: '1', MOUSSE_REPO_ROOT: '/src',
      npm_lifecycle_event: 'dev', npm_config_cache: '/x', INIT_CWD: '/src',
      VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc.sock', VSCODE_GIT_ASKPASS_NODE: '/x', NODE_OPTIONS: '--require /tmp/x.js',
      TERM: 'dumb', TERM_PROGRAM: 'vscode', TMUX: '/tmp/tmux', KITTY_WINDOW_ID: '1', SHLVL: '3', OLDPWD: '/'
    })).toEqual(own)
  })

  it('keeps the person\'s own Node options, which no editor set', () => {
    expect(programEnvironment({ NODE_OPTIONS: '--max-old-space-size=8192' })).toEqual({ NODE_OPTIONS: '--max-old-space-size=8192' })
  })

  it('keeps a Mousse home of its own, so `mousse-cli` in the terminal talks to this Mousse', () => {
    expect(programEnvironment({ MOUSSE_HOME: '/data/mousse' })).toEqual({ MOUSSE_HOME: '/data/mousse' })
    expect(programEnvironment({ MOUSSE_HOME: join(homedir(), '.mousse') })).toEqual({})
  })

  it('takes the AppImage\'s own folders out of the search paths and leaves the person\'s', () => {
    expect(programEnvironment({
      APPIMAGE: '/apps/Mousse.AppImage', APPDIR: '/tmp/.mount_Mousse1', ARGV0: 'Mousse',
      PATH: '/tmp/.mount_Mousse1/usr/bin:/usr/bin', LD_LIBRARY_PATH: '/tmp/.mount_Mousse1/usr/lib'
    })).toEqual({ PATH: '/usr/bin' })
  })
})
