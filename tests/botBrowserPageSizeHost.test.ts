/**
 * Which size the page of a browser without a window takes, and when, as a thread's views (`ThreadBrowsers`) ask, on the
 * host (no browser): the page takes the size of
 * the split view that is seen; with two windows' split views, the one that holds the browser, else the
 * one opened last; a window that only shows the small preview never sizes it; when no split view is
 * seen the page goes back to its default. A resize waits for the agent's step under way without stopping
 * it, and goes ahead of the agent's steps that wait.
 */
import { describe, expect, it } from 'vitest'
import { BrowserTurns, OWNER_CUT_IN_MS } from '../src/mms/browser/viewer/BrowserTurns'

describe('a resize in the browser\'s turn', () => {
  it('waits for the agent\'s step under way without stopping it, and goes ahead of the agent\'s steps that wait', async () => {
    const turns = new BrowserTurns()
    const order: string[] = []
    let finish!: () => void
    const step = turns.run(async (held) => {
      order.push('step starts')
      await new Promise<void>((resolve) => { finish = resolve })
      order.push(held.aborted ? 'step stopped' : 'step ends')
    }, { yields: true })
    const next = turns.run(async () => { order.push('next step') })
    const resize = turns.personCall(async () => { order.push('resize') }, { busy: () => new Error('busy') })
    // Well past the moment after which a person's input would stop the agent's step.
    await new Promise((resolve) => setTimeout(resolve, OWNER_CUT_IN_MS * 3))
    expect(order).toEqual(['step starts'])
    finish()
    await Promise.all([step, next, resize])
    expect(order).toEqual(['step starts', 'step ends', 'resize', 'next step'])
  })
})
