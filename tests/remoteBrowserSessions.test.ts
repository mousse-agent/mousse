/**
 * The main process's remote browser sessions (issue #2706), with Electron stood in for: a tab whose first ask for its
 * proxy failed (the service was still starting) is not left blocked: loading it again asks again, and the held page
 * loads once the proxy is set.
 */
import { describe, expect, it, vi } from 'vitest'
import { RemoteBrowserSessions } from '../src/main/browser/remoteBrowserSessions'

function electron() {
  const loaded: string[] = []
  let guard: ((details: { url: string; resourceType: string; webContentsId?: number }, callback: (answer: object) => void) => void) | undefined
  const session = {
    setProxy: vi.fn(async () => {}),
    closeAllConnections: vi.fn(async () => {}),
    webRequest: {
      onBeforeRequest: vi.fn((...args: unknown[]) => {
        guard = (args.length === 1 ? args[0] : args[1]) as typeof guard
      })
    }
  }
  return {
    loaded,
    session,
    request: (url: string) =>
      new Promise<object>((resolve) => guard!({ url, resourceType: 'mainFrame', webContentsId: 7 }, resolve)),
    port: { sessionFor: () => session as never, contentsById: () => ({ isDestroyed: () => false, loadURL: async (url: string) => void loaded.push(url) }) as never }
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('a remote tab whose first ask for its proxy failed', () => {
  it('asks again when the guard holds its page, and loads the page once the proxy is set', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    const access = { port: 4321, username: 'mousse', password: 'secret' }
    const ask = vi.fn().mockRejectedValueOnce(new Error('disabled')).mockResolvedValue(access)
    remote.attach('persist:p-on-nod_x', ask)
    await settle()
    // The page is held: no proxy yet.
    expect(await e.request('http://localhost:5173/')).toEqual({ cancel: true })
    expect(e.session.setProxy).not.toHaveBeenCalled()
    remote.loadFailed('persist:p-on-nod_x', 7, -20, 'http://localhost:5173/', true)
    await settle()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(e.session.setProxy).toHaveBeenCalledWith(expect.objectContaining({ proxyRules: '127.0.0.1:4321' }))
    expect(e.loaded).toEqual(['http://localhost:5173/'])
    expect(remote.credentialsFor({ isProxy: true, host: '127.0.0.1', port: 4321 })).toEqual(access)
  })
})
