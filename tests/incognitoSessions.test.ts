/**
 * Ending an incognito chat's browser session (issue #3164): its pages close first, so none can write to it again, then
 * its cookies, storage, cache and sign-in cache are cleared, and the call answers only once all of it is done. The
 * sessions a window's pages used are cleared when the window closes too, since the app can stay open in the tray.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  discardIncognitoSessions,
  endIncognitoSessionsWithPage,
  markIncognitoSession,
  noteWindowIncognitoSession,
  takeWindowIncognitoSessions
} from '../src/main/browser/incognitoSessions'

/** A tab page: a `<webview>` guest, which only the window removes (close() alone does not destroy it). */
class Guest extends EventEmitter {
  destroyed = false
  crashed = false
  constructor(readonly session: object, readonly log: string[], readonly name: string) { super() }
  isDestroyed(): boolean { return this.destroyed }
  close(): void { this.log.push(`close ${this.name}`) }
  forcefullyCrashRenderer(): void {
    this.crashed = true
    this.log.push(`end ${this.name}`)
  }
  /** The window drops the page. */
  drop(): void {
    this.destroyed = true
    this.log.push(`destroyed ${this.name}`)
    this.emit('destroyed')
  }
}

const fakeSession = (log: string[], name: string) => ({
  clearStorageData: vi.fn(async () => { log.push(`clear storage ${name}`) }),
  clearCache: vi.fn(async () => { log.push(`clear cache ${name}`) }),
  clearAuthCache: vi.fn(async () => { log.push(`clear auth ${name}`) })
})

describe('discarding an incognito session', () => {
  it('closes and ends its pages first, waits until they are gone, then clears it; other pages stay', async () => {
    const log: string[] = []
    const secret = {}, other = {}
    markIncognitoSession(secret as never, 'inc.0123456789abcdef')
    markIncognitoSession(other as never, 'inc2.0123456789abcdef')
    const page = new Guest(secret, log, 'secret page')
    const kept = new Guest(other, log, 'other chat page')
    const saved = new Guest({}, log, 'saved session page')
    const cleared = fakeSession(log, 'secret')
    let done = false
    const discarding = discardIncognitoSessions(new Map([['inc.0123456789abcdef', 'mousse-incognito-prf--inc.0123456789abcdef']]), {
      guests: () => [page, kept, saved] as never,
      fromPartition: (partition) => {
        expect(partition).toBe('mousse-incognito-prf--inc.0123456789abcdef')
        return cleared as never
      }
    }).then(() => { done = true })
    await Promise.resolve()
    // Nothing is cleared while its page is still there; that page runs no script meanwhile.
    expect(log).toEqual(['close secret page', 'end secret page'])
    expect(done).toBe(false)
    page.drop()
    await discarding
    expect(log).toEqual(['close secret page', 'end secret page', 'destroyed secret page', 'clear storage secret', 'clear cache secret', 'clear auth secret'])
    expect(kept.crashed || saved.crashed).toBe(false)
  })

  it('clears it after a page that never goes, once the wait runs out', async () => {
    vi.useFakeTimers()
    try {
      const log: string[] = []
      const secret = {}
      markIncognitoSession(secret as never, 'inc3.0123456789abcdef')
      const stuck = new Guest(secret, log, 'stuck page')
      const cleared = fakeSession(log, 'secret')
      const discarding = discardIncognitoSessions(new Map([['inc3.0123456789abcdef', 'p']]), {
        guests: () => [stuck] as never, fromPartition: () => cleared as never, closeTimeoutMs: 500
      })
      await vi.advanceTimersByTimeAsync(499)
      expect(cleared.clearStorageData).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await discarding
      expect(log).toEqual(['close stuck page', 'end stuck page', 'clear storage secret', 'clear cache secret', 'clear auth secret'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a window that closes', () => {
  it('hands over every incognito session its pages used, once, to be cleared', () => {
    noteWindowIncognitoSession(7, 'inc.0123456789abcdef', 'mousse-incognito-prf--inc.0123456789abcdef')
    noteWindowIncognitoSession(7, 'incognito-draft-1.0123456789abcdef', 'mousse-incognito-prf--incognito-draft-1.0123456789abcdef')
    noteWindowIncognitoSession(8, 'inc2.0123456789abcdef', 'mousse-incognito-prf--inc2.0123456789abcdef')
    expect([...takeWindowIncognitoSessions(7).keys()]).toEqual(['inc.0123456789abcdef', 'incognito-draft-1.0123456789abcdef'])
    expect(takeWindowIncognitoSessions(7).size).toBe(0)
    expect([...takeWindowIncognitoSessions(8).keys()]).toEqual(['inc2.0123456789abcdef'])
  })
})

// The window's page holds the only copy of its incognito keys: a reload loses them, so main ends their sessions then.
describe("a window's page that reloads, crashes or closes", () => {
  it('ends the incognito sessions its tabs used, once, at the first of them', async () => {
    const page = Object.assign(new EventEmitter(), { id: 11 })
    const cleared: string[][] = []
    endIncognitoSessionsWithPage(page as never, async (sessions) => { cleared.push([...sessions.keys()]) })
    noteWindowIncognitoSession(11, 'incognito-draft-1.0123456789abcdef', 'mousse-incognito-prf--incognito-draft-1.0123456789abcdef')
    noteWindowIncognitoSession(12, 'inc9.0123456789abcdef', 'mousse-incognito-prf--inc9.0123456789abcdef')
    page.emit('did-navigate')
    expect(cleared).toEqual([['incognito-draft-1.0123456789abcdef']])
    // A session the reloaded page starts is its own, and goes with it in turn; another window's stays.
    noteWindowIncognitoSession(11, 'incognito-draft-2.0123456789abcdef', 'mousse-incognito-prf--incognito-draft-2.0123456789abcdef')
    page.emit('render-process-gone')
    page.emit('destroyed')
    expect(cleared).toEqual([['incognito-draft-1.0123456789abcdef'], ['incognito-draft-2.0123456789abcdef']])
    expect([...takeWindowIncognitoSessions(12).keys()]).toEqual(['inc9.0123456789abcdef'])
  })
})
