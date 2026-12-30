// How a person reads a channel in the built app: what it shows, the wheel, and scrolling up to its first message. Used
// by the checks that scroll (history-check.mjs, files-check.mjs).
import { Failed, until } from './lib.mjs'

const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

/** The app shows exactly these messages: none missing, none twice, none in another place. */
export function same(shown, wanted) {
  const at = wanted.findIndex((message, i) => shown[i] !== message)
  must(at < 0, `message ${at + 1} of ${wanted.length} is ${shown[at] ? 'another one' : 'missing'}, of ${shown.length} shown`)
  must(shown.length === wanted.length, `${shown.length} messages show, not ${wanted.length}`)
}

/** The open channel of this app (`Desktop`). */
export function reading(desktop) {
  /** What the open channel shows: its messages in order, how far it is scrolled, and what it says above the first one. */
  const look = () => desktop.js(`(() => {
    const log = document.querySelector('[role="log"].group-transcript')
    if (!log || log.getAttribute('aria-busy') === 'true') return null
    const line = log.querySelector('.group-earlier')
    return { ids: [...log.querySelectorAll('article[data-message-id]')].map((row) => row.dataset.messageId), top: log.scrollTop,
      line: line?.innerText.trim() ?? '', failed: !!line?.querySelector('[role="alert"]'), removed: [...log.querySelectorAll('.chat-start-hint')].some((hint) => hint.innerText.includes('Older messages were removed.')) }
  })()`)
  /** Waits for the channel to look so, and gives how it looks then. */
  const looks = (what, ms, so, every = 50) => until(what, ms, async () => {
    const now = await look()
    return now && so(now) ? now : undefined
  }, every)
  /** Turns the wheel over the messages, as a person does. Up is less than zero. */
  async function wheel(deltaY) {
    const { x, y } = await desktop.js(`(() => { const r = document.querySelector('.group-transcript').getBoundingClientRect(); if (!r.width) throw new Error('no messages to scroll'); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await desktop.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
  }
  /** Scrolls to the top once, and waits for the page that this asks for. */
  async function pageBack(before) {
    await wheel(-before.top - 400)
    const now = await looks(`an older page comes before the ${before.ids.length} messages`, 20_000, (now) => now.failed || now.ids[0] !== before.ids[0])
    must(!now.failed, 'an older page could not be loaded: ' + now.line)
    return now
  }
  /** Scrolls up for as long as the app offers older messages, to the one that is the first. */
  async function readBack(first) {
    let now = await looks('older messages are offered', 20_000, ({ ids, line }) => ids[0] === first || !!line)
    while (now.ids[0] !== first) {
      // Between two pages the line can be gone for a moment, while the Group is read again.
      now = await looks('older messages are offered', 20_000, ({ ids, line }) => ids[0] === first || !!line)
      if (now.ids[0] !== first) now = await pageBack(now)
    }
    return looks('nothing older is offered at the first message', 5000, ({ line }) => !line)
  }
  /** Two looks at the scrolling a moment apart are the same: it came to rest. */
  async function rest() {
    let before
    return looks('the scrolling comes to rest', 5000, (now) => {
      const still = before === now.top
      before = now.top
      return still
    }, 120)
  }
  /** Where the first message that is whole on screen sits, or the one asked for. */
  const at = (message) => desktop.js(`(() => {
    const log = document.querySelector('.group-transcript'), box = log.getBoundingClientRect()
    const row = [...log.querySelectorAll('article[data-message-id]')].find((row) => ${message ? `row.dataset.messageId === ${JSON.stringify(message)}` : `row.querySelector('.group-message-text').getBoundingClientRect().top >= box.top`})
    return { id: row.dataset.messageId, top: row.querySelector('.group-message-text').getBoundingClientRect().top - box.top, scrolled: log.scrollTop }
  })()`)
  return { look, looks, wheel, pageBack, readBack, rest, at }
}
