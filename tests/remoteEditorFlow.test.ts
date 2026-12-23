import { describe, expect, it } from 'vitest'
import { remoteFolder, remoteRoute, resolveRemoteOpen, type Ask } from '../src/main/remoteEditorFlow'
import { newId } from '../src/shared/net'
import type { EditorSshStatus } from '../src/shared/net/local'
import { qualifyId } from '../src/shared/threadRef'

const node = newId('node')
const threadId = qualifyId(node, 't1')
const folder = { path: '/home/me/app', uriPath: '/home/me/app', style: 'posix', platform: 'linux', kind: 'project' }

/** A refusal as a window sees it: the daemon's error with its code and details. */
const refused = (code: string, message = 'refused', details?: unknown) => Object.assign(new Error(message), { code, details })

const status = (patch: Partial<EditorSshStatus> = {}): EditorSshStatus => ({
  available: true,
  enabled: true,
  included: false,
  includeLine: 'Include ~/.mousse/ssh/config',
  userConfig: '~/.ssh/config',
  mousseConfig: '/h/.mousse/ssh/config',
  knownHosts: '/h/.mousse/ssh/known_hosts',
  noticePending: false,
  computers: [],
  ...patch
})

interface Script {
  approval?: string
  folders?: Array<unknown | Error>
  restore?: Error | 'ok'
  prepare?: unknown
  /** What `net.editor.alias` answers (the aliases only); `prepare` when not given. */
  alias?: unknown
  status?: EditorSshStatus
}

/** A daemon that answers from a script and records what it was asked. */
function daemon(script: Script) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const folders = [...(script.folders ?? [folder])]
  const ask: Ask = async (method, params) => {
    calls.push({ method, params })
    switch (method) {
      case 'net.ssh.target':
        return script.approval ? { endpoint: script.approval } : {}
      case 'editor.folder': {
        const next = folders.length > 1 ? folders.shift() : folders[0]
        if (next instanceof Error) throw next
        return next
      }
      case 'workspace.restore':
        if (script.restore instanceof Error) throw script.restore
        return { metadata: {} }
      case 'net.editor.ssh.status':
        return script.status ?? status()
      case 'net.editor.ssh.prepare':
        return script.prepare
      case 'net.editor.alias':
        return script.alias ?? script.prepare
      default:
        throw new Error(`unexpected ${method}`)
    }
  }
  return { ask, calls, methods: () => calls.map((call) => call.method) }
}

describe('how this computer reaches the computer that runs a thread', () => {
  it('offers no route when none is approved and Mousse’s proxy command does not exist yet', async () => {
    const d = daemon({})
    expect(await remoteRoute(d.ask, node, { proxyReady: false })).toEqual({ kind: 'none' })
    // Mousse’s own SSH settings are not even read.
    expect(d.methods()).toEqual(['net.ssh.target'])
  })

  it('treats an approval that is not a valid address, and a daemon that cannot answer, as none', async () => {
    expect((await remoteRoute(daemon({ approval: '-oProxyCommand=id' }).ask, node, { proxyReady: false })).kind).toBe('none')
    const broken: Ask = async () => {
      throw new Error('method not found')
    }
    expect((await remoteRoute(broken, node, { proxyReady: true })).kind).toBe('none')
  })
})

describe('the folder a thread works in on its computer', () => {
  it('does not restore a worktree that needs recovery', async () => {
    const d = daemon({ folders: [refused('workspace_not_ready', 'moved', { state: 'recovery_required' })] })
    expect(await remoteFolder(d.ask, threadId)).toEqual({ ok: false, reason: 'worktree_recovery' })
    expect(d.methods()).toEqual(['editor.folder'])
  })

  it('refuses an answer that disagrees with itself, so a crafted reply cannot pick the folder', async () => {
    const d = daemon({ folders: [{ ...folder, uriPath: '/etc' }] })
    expect(await remoteFolder(d.ask, threadId)).toEqual({ ok: false, reason: 'folder_not_openable' })
    expect(await remoteFolder(daemon({ folders: [{ ...folder, path: '/srv/../etc', uriPath: '/srv/../etc' }] }).ask, threadId)).toEqual({ ok: false, reason: 'folder_not_openable' })
    expect(await remoteFolder(daemon({ folders: ['/home/me/app'] }).ask, threadId)).toEqual({ ok: false, reason: 'folder_not_openable' })
  })
})

describe('everything an editor needs for a thread of another computer', () => {
  it('makes only the alias, and only when the folder is known: the Include line waits for the check', async () => {
    const alias = 'mousse-studio-3fa2c1'
    const ready = { ok: true, added: false, status: status({ computers: [{ node, alias, name: 'Studio', hostKeyPinned: true }] }) }
    const d = daemon({ alias: ready })
    expect(await resolveRemoteOpen(d.ask, threadId, { proxyReady: true })).toEqual({
      ok: true,
      host: { kind: 'mousse', alias },
      config: '/h/.mousse/ssh/config',
      folder: { style: 'posix', path: '/home/me/app', uriPath: '/home/me/app', platform: 'linux' }
    })
    // The user's ~/.ssh/config is not touched here: `net.editor.ssh.prepare` is what adds the line.
    expect(d.methods()).toEqual(['net.ssh.target', 'net.editor.ssh.status', 'editor.folder', 'net.editor.alias'])
    expect(d.methods()).not.toContain('net.editor.ssh.prepare')

    // A refused folder makes no alias either.
    const refusedFolder = daemon({ folders: [refused('folder_protected')], alias: ready })
    await resolveRemoteOpen(refusedFolder.ask, threadId, { proxyReady: true })
    expect(refusedFolder.methods()).not.toContain('net.editor.alias')
    expect(refusedFolder.methods()).not.toContain('net.editor.ssh.prepare')
  })
})
