import { describe, expect, it } from 'vitest'
import { remoteEditorPath } from '../src/shared/bridge/editorFolder'
import { checkedFolder, encodeUriPath, parseSshTarget, RemoteOpenError, remoteLaunchArguments, sshRemoteAuthority, type RemoteHost } from '../src/main/remoteEditor'

const mousse = (alias: string): RemoteHost => ({ kind: 'mousse', alias })
const folderOf = (path: string, style: 'posix' | 'windows' = 'posix', platform?: string) => ({ path, style, uriPath: remoteEditorPath(path, style), ...(platform ? { platform } : {}) })
const launch = (editorId: string, host: RemoteHost, folder: unknown) => remoteLaunchArguments({ editorId, host, folder })

describe('the address of a remote folder', () => {
  it('encodes each segment, so `#`, `?`, `%`, spaces and quotes stay part of the name', () => {
    const encoded = (path: string) => encodeUriPath(checkedFolder(folderOf(path)))
    expect(encoded('/home/me/My Project/caf\u00e9 #1')).toBe('/home/me/My%20Project/caf%C3%A9%20%231')
    expect(encoded('/srv/100%/what?/a?b#c')).toBe('/srv/100%25/what%3F/a%3Fb%23c')
    expect(encoded("/srv/it's (1)!*")).toBe('/srv/it%27s%20%281%29%21%2A')
    // A backslash is an ordinary character in a posix name; it is encoded, not read as a separator.
    expect(encoded('/srv/a\\b')).toBe('/srv/a%5Cb')
    // A slash cannot appear inside a segment, so a name cannot climb out of its folder.
    expect(launch('vscode', mousse('mousse-w-aaaaaa'), folderOf('/srv/a%2Fb')).uri).toBe('vscode-remote://ssh-remote+mousse-w-aaaaaa/srv/a%252Fb')
    expect(launch('vscode', mousse('mousse-w-aaaaaa'), folderOf('/srv//app/./x/')).uri).toBe('vscode-remote://ssh-remote+mousse-w-aaaaaa/srv/app/x')
  })
})

describe('the Zed address', () => {
  it('refuses a name that is not one of Mousse’s, and keeps shell words out of the argument', () => {
    expect(() => launch('zed', mousse('-oProxyCommand=id'), folderOf('/srv/app'))).toThrow(RemoteOpenError)
    for (const path of ['/srv/app --new-window', '/srv/$(id)', "/srv/'x'", '/srv/a b;c']) {
      const { uri } = launch('zed', mousse('mousse-w-aaaaaa'), folderOf(path))
      expect(uri.slice('ssh://mousse-w-aaaaaa'.length)).not.toMatch(/[\s"'`$;&|<>()\\]/u)
    }
  })
})

describe('the JetBrains Toolbox link', () => {
  const base = 'jetbrains://gateway/ssh/environment?'

  it('encodes the path so it cannot add or change a field of the link', () => {
    const { uri } = launch('webstorm', mousse('mousse-w-aaaaaa'), folderOf('/srv/a&h=evil/b?c#d'))
    expect(uri).toBe(`${base}h=mousse-w-aaaaaa&launchIde=true&ideHint=WS&projectHint=/srv/a%26h%3Devil/b%3Fc%23d`)
    const fields = new URL(uri).searchParams
    expect(fields.getAll('h')).toEqual(['mousse-w-aaaaaa'])
    expect(fields.get('projectHint')).toBe('/srv/a&h=evil/b?c#d')
    expect(() => launch('idea', mousse('mousse-a&b'), folderOf('/srv/app'))).toThrow(RemoteOpenError)
  })
})

describe('the answer of the computer that runs the thread is checked, not trusted', () => {
  it('refuses a uriPath that is not what its own path gives', () => {
    const refuse = (answer: unknown) => expect(() => checkedFolder(answer)).toThrow(/cannot be opened in an editor/)
    refuse({ path: '/home/me/app', style: 'posix', uriPath: '/etc' })
    refuse({ path: '/home/me/app', style: 'posix', uriPath: '/home/me/app/../../etc' })
    refuse({ path: '/home/me/app', style: 'posix', uriPath: '/home/me/app/' })
    refuse({ path: 'C:\\Users\\me', style: 'windows', uriPath: '/c:/Users/me' })
    refuse({ path: 'C:\\Users\\me', style: 'posix', uriPath: '/C:/Users/me' })
    // The drive-less form of a Windows path is not an address.
    refuse({ path: '/home/me', style: 'windows', uriPath: '/home/me' })
  })

  it('refuses paths that are not folders to name by path', () => {
    const refuse = (path: string, style: 'posix' | 'windows' = 'posix') => expect(() => checkedFolder({ path, style, uriPath: path })).toThrow(RemoteOpenError)
    refuse('relative/dir')
    refuse('/srv/../etc')
    refuse('/srv/app\n--new-window')
    refuse('/srv/app\u0000')
    refuse('\\\\server\\share\\dir', 'windows')
    refuse('\\\\?\\C:\\dir', 'windows')
    refuse('C:relative', 'windows')
    refuse('')
  })

  it('keeps the system the computer reported only when it agrees with the folder’s style', () => {
    expect(checkedFolder(folderOf('/home/me/app', 'posix', 'win32'))).not.toHaveProperty('platform')
    expect(checkedFolder(folderOf('C:\\x', 'windows', 'linux'))).not.toHaveProperty('platform')
    expect(checkedFolder({ ...folderOf('/home/me/app'), platform: 'linux; id' })).not.toHaveProperty('platform')
    expect(checkedFolder({ ...folderOf('/home/me/app'), platform: 7 })).not.toHaveProperty('platform')
  })

  it('keeps the owner path out of the way of the command line: nothing in the address is a flag or a shell word', () => {
    const attacks = ['/srv/app --new-window', '/srv/app;id', '/srv/$(id)', '/srv/`id`', "/srv/'x'", '/srv/a"b', '/srv/a|b', '/srv/a&b', '/srv/a b%00']
    for (const path of attacks) {
      const launched = launch('vscode', mousse('mousse-w-aaaaaa'), folderOf(path))
      if (launched.kind !== 'command') throw new Error('expected a command')
      const { args, uri } = launched
      // One flag, one value; the value starts with the scheme and holds no raw space, quote or shell character.
      expect(args).toHaveLength(2)
      expect(args[0]).toBe('--folder-uri')
      expect(uri.startsWith('vscode-remote://ssh-remote+mousse-w-aaaaaa/')).toBe(true)
      expect(uri.slice('vscode-remote://ssh-remote+mousse-w-aaaaaa'.length)).not.toMatch(/[\s"'`$;&|<>()\\]/u)
    }
  })
})

describe('the SSH name an editor connects to', () => {
  it('uses one of Mousse\u2019s own names only in its own shape', () => {
    expect(sshRemoteAuthority(mousse('mousse-workbox-3fa2c1'))).toBe('mousse-workbox-3fa2c1')
    for (const alias of ['workbox', 'Mousse-x', 'mousse-', 'mousse-a b', 'mousse-a/../b', 'mousse-a@b', '-oProxyCommand=id', 'mousse-a;id', 'mousse-' + 'a'.repeat(81)]) {
      expect(() => sshRemoteAuthority(mousse(alias))).toThrow(RemoteOpenError)
    }
  })

  it('reads an approved address in the shape SSH setup stores, and refuses anything that could be an option', () => {
    expect(parseSshTarget('me@box.example.com:2222')).toEqual({ user: 'me', host: 'box.example.com', port: 2222 })
    expect(parseSshTarget('box')).toEqual({ host: 'box' })
    expect(parseSshTarget('[::1]:22')).toEqual({ host: '::1', port: 22 })
    for (const bad of ['-oProxyCommand=id', '-p', 'me@-box', 'box name', 'box;id', 'box$(id)', 'ssh://box', 'box/path', 'box:0', 'box:70000', '', 'a'.repeat(300), 'me@@box', 'box\nHost x', 42, null, undefined]) {
      expect(parseSshTarget(bad)).toBeUndefined()
    }
  })
})
