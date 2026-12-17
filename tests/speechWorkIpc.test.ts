import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { registerSpeechWorkIpc } from '../src/main/ipc/speechWorkIpc'

/** A window's contents: its background throttling, and the events that end its page. */
class FakeContents extends EventEmitter {
  throttling: boolean
  destroyed = false
  sets: boolean[] = []
  constructor(throttling = true) {
    super()
    this.throttling = throttling
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  getBackgroundThrottling(): boolean {
    return this.throttling
  }
  setBackgroundThrottling(allowed: boolean): void {
    if (this.destroyed) throw new Error('Object has been destroyed')
    this.throttling = allowed
    this.sets.push(allowed)
  }
}

function setup() {
  const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>()
  registerSpeechWorkIpc(((channel: string, handler: (event: { sender: unknown }, ...args: unknown[]) => unknown) => {
    handlers.set(channel, handler)
  }) as never)
  const working = (sender: FakeContents, busy: unknown) => handlers.get('speech:working')!({ sender }, busy)
  return { working }
}

describe('a window doing speech work for another device', () => {
  it('turns its background throttling off while it works and back on after', () => {
    const { working } = setup()
    const window = new FakeContents()
    working(window, true)
    expect(window.throttling).toBe(false)
    working(window, false)
    expect(window.throttling).toBe(true)
  })

  it('gives back the setting the window had, also when that was off', () => {
    const { working } = setup()
    const window = new FakeContents(false)
    working(window, true)
    working(window, false)
    expect(window.throttling).toBe(false)
  })

  it('takes a repeated start or stop as one', () => {
    const { working } = setup()
    const window = new FakeContents()
    working(window, true)
    working(window, true)
    working(window, false)
    working(window, false)
    expect(window.sets).toEqual([false, true])
  })

  it('keeps each window to its own state', () => {
    const { working } = setup()
    const a = new FakeContents()
    const b = new FakeContents()
    working(a, true)
    working(b, true)
    working(a, false)
    expect(a.throttling).toBe(true)
    expect(b.throttling).toBe(false)
  })

  it('ignores anything but true or false', () => {
    const { working } = setup()
    const window = new FakeContents()
    working(window, 'yes')
    expect(window.sets).toEqual([])
  })

  // The page that said it works can go without saying it stopped.
  for (const ending of ['render-process-gone', 'did-navigate'] as const) {
    it(`gives the setting back when the page ends with ${ending}`, () => {
      const { working } = setup()
      const window = new FakeContents()
      working(window, true)
      window.emit(ending)
      expect(window.throttling).toBe(true)
      // The next page starts again from the window's own setting.
      working(window, true)
      expect(window.throttling).toBe(false)
    })
  }

  it('leaves a closed window alone', () => {
    const { working } = setup()
    const window = new FakeContents()
    working(window, true)
    window.destroyed = true
    window.emit('destroyed')
    expect(window.sets).toEqual([false])
    expect(() => working(window, false)).not.toThrow()
    expect(() => working(window, true)).not.toThrow()
  })
})
