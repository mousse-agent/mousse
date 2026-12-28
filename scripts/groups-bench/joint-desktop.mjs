// The desktop app as a party to the phone's private conversation (mousse-client scripts/joint-check/steps-private.mjs,
// `private-start-desktop`): its real screens (src/renderer/components/groups/PrivateConversations.tsx and the channel's
// "Private conversations" button in GroupWorkspace.tsx), and its own data, read through its own Groups calls.
import { Failed, until } from './lib.mjs'

const PANEL = 'aside.group-private'

/**
 * What the steps use of the desktop, as `world.desktopSide`. `desktop`: the bench's Desktop; `place`: the world's place.
 * Nothing here reloads or reopens a screen unless the step says it does: `waitShown` only looks.
 */
export function desktopSide({ desktop, place }) {
  const text = (value) => JSON.stringify(value)
  /** Clicks the element `find` (a JS expression) gives, as Desktop.click does for a label. */
  async function clickOn(what, find) {
    const spot = `(() => {
      const it = (${find})
      if (!it || it.disabled || !it.checkVisibility()) return null
      const r = it.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
      const top = document.elementFromPoint(x, y)
      return top && (it.contains(top) || top.contains(it)) ? { x, y } : null
    })()`
    const { x, y } = await until(`${what} can be clicked on the desktop`, 20_000, async () => (await desktop.js(spot)) ?? undefined)
    await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    for (const type of ['mousePressed', 'mouseReleased']) await desktop.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  /** How many visible elements of the private panel say exactly `words`. */
  const shownTimes = (words) => desktop.js(`[...document.querySelectorAll('${PANEL} [dir="auto"]')].filter((x) => x.checkVisibility() && x.textContent.trim() === ${text(words)}).length`)
  return {
    /** The channel, then its private conversations: the list, open before anything is sent. */
    async openList() {
      await desktop.openChannel(place.group, place.channel)
      await clickOn('the "Private conversations" button', `[...document.querySelectorAll('button')].find((x) => /^Private conversations(, \\d+ unread)?$/.test(x.getAttribute('aria-label') ?? ''))`)
      await until('the desktop shows its private conversations', 20_000, async () => (await desktop.js(`!!document.querySelector('${PANEL}[aria-label="Private conversations"]')`)) || undefined)
    },
    /**
     * Waits, touching nothing, until the open private screen shows `words`. Gives how long that took. Fails if it never
     * does: then it did not come by itself.
     */
    async waitShown(words, ms = 60_000) {
      const from = Date.now()
      await until(`the desktop shows "${words}" by itself`, ms, async () => ((await shownTimes(words)) > 0) || undefined)
      return Date.now() - from
    },
    /** Opens the conversation whose row shows `words` last, and waits for `words` in it, once. */
    async open(words) {
      await clickOn(`the conversation of "${words}"`, `[...document.querySelectorAll('${PANEL} .group-private-list button')].find((x) => [...x.querySelectorAll('[dir="auto"]')].some((y) => y.textContent.trim() === ${text(words)}))`)
      await until('the desktop opens the private conversation', 20_000, async () => (await desktop.js(`!!document.querySelector('${PANEL}[aria-label="Private conversation"]')`)) || undefined)
      await until(`the desktop shows "${words}" once in the conversation`, 20_000, async () => ((await shownTimes(words)) === 1) || undefined)
    },
    /** `words` shows exactly `times` times in the open conversation. */
    shownTimes,
    /** Answers in the conversation's own box, as a person types and presses Enter. */
    async reply(words) {
      await until('the private box takes words', 20_000, async () => (await desktop.js(`(() => { const box = document.querySelector('${PANEL} textarea'); if (!box || box.disabled) return false; box.focus(); return document.activeElement === box })()`)) || undefined)
      await desktop.send('Input.insertText', { text: words })
      await until('the words are in the private box', 5000, async () => (await desktop.js(`document.activeElement?.value === ${text(words)}`)) || undefined)
      await desktop.press('Enter', 13)
    },
    /** The channel's private conversations as the desktop's own Groups client has them: `[{ conversationId, messages: [{ messageId, text }] }]`. */
    async conversations() {
      const { groupId, channelId } = place
      const { conversations } = await desktop.request('groups.private.list', { groupId, channelId })
      if (!Array.isArray(conversations)) throw new Failed("the desktop did not return a private list")
      const out = []
      for (const one of conversations) {
        if (one?.groupId !== groupId || one.channelId !== channelId || !one.conversationId) throw new Failed("the desktop's conversation did not match its channel")
        const answer = await desktop.request('groups.private.open', { groupId, conversationId: one.conversationId })
        // The window gets a GroupPage after the daemon verifies the native conversation envelope.
        if (answer?.groupId !== groupId || answer.channelId !== channelId || !Array.isArray(answer.messages)) throw new Failed("the desktop's private page did not match its channel")
        const messages = answer.messages.map(({ messageId, text: said }) => {
          if (typeof messageId !== 'string' || !messageId || typeof said !== 'string') throw new Failed("the desktop returned an incomplete private message")
          return { messageId, text: said }
        })
        out.push({ conversationId: one.conversationId, messages })
      }
      return out
    },
    /** The desktop's person removes a member, in People & requests, with the simulated confirmation. */
    async removeMember(name) {
      await desktop.armConsent()
      await desktop.openChannel(place.group, place.channel)
      await desktop.click('Group settings')
      await desktop.click('People & requests')
      await desktop.click('Remove ' + name)
      await desktop.click('Remove from Group')
      await desktop.click('Close Group settings')
    },
  }
}
