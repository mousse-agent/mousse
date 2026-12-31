import { motionOff, scaleMotionMs } from '../../../lib/motion'

/**
 * Motion of the Devices page. A change shows at once: what left is gone, and what is new fades in where it belongs
 * (`dp-in` in devices-page.css). The one thing that travels is a card, from the shape it had to the shape it has now,
 * and it takes as long as the fade.
 *
 * `data-card="name"` follows a card by its name, so it stays the same card when React draws a new one. Its
 * `.dp-surface` changes shape, and a `.dp-clip` in it shows only what is inside that shape. What stands between the two
 * cards of a `.dp-duo` (`.dp-mid`) stays in the middle of them, and what comes after them stays under them.
 */

/** The clock of the page: `--dp-move` in devices-page.css is the same. */
const MS = 200
const EASE = 'cubic-bezier(.5, 1, .89, 1)'

/** How long a change takes here; 0 where nothing moves. */
export const cardMotionMs = (): number => (typeof Element.prototype.animate === 'function' ? scaleMotionMs(MS) : 0)

/** A card's top, right, bottom and left edge. */
type Edges = readonly [number, number, number, number]

interface Card {
  from: Edges
  to: Edges
  moves: Animation[]
}

/** Where a card is seen now, part of the way there while it still moves. */
const seen = ({ from, to, moves }: Card): Edges => {
  const share = moves[0]?.effect?.getComputedTiming().progress ?? 1
  return to.map((edge, i) => from[i]! + (edge - from[i]!) * share) as unknown as Edges
}

function move(el: Element, from: Edges, to: Edges): Animation[] {
  const run = (part: Element | null, start: Keyframe, end: Keyframe) => (part ? [part.animate([start, end], { duration: scaleMotionMs(MS), easing: EASE })] : [])
  const surface = el.querySelector('.dp-surface')
  if (!surface) return run(el, { translate: `0 ${from[0] - to[0]}px` }, { translate: '0 0' })
  const inset = from.map((edge, i) => `${i === 0 || i === 3 ? edge - to[i]! : to[i]! - edge}px`).join(' ')
  const round = `round ${getComputedStyle(surface).borderRadius}`
  return [
    ...run(surface, { inset }, { inset: '0px' }),
    ...run(el.querySelector('.dp-clip'), { clipPath: `inset(${inset} ${round})` }, { clipPath: `inset(0px ${round})` })
  ]
}

/** Follows the cards in `page` until the returned function is called. As the page's `ref` it begins whenever the page is drawn. */
export function followCards(page: HTMLElement | null): (() => void) | undefined {
  if (typeof page?.animate !== 'function') return undefined
  let cards = new Map<string | Element, Card>()
  let width = page.clientWidth
  const look = () => {
    // A narrower window is no change of the page.
    const still = motionOff() || width !== page.clientWidth
    width = page.clientWidth
    const now = new Map<string | Element, Card>()
    const under = page.querySelector<HTMLElement>('.dp-duo')?.offsetHeight ?? 0
    for (const el of page.querySelectorAll<HTMLElement>('[data-card], .dp-mid, .dp-duo ~ *')) {
      const id = el.dataset.card ?? el
      const { offsetTop: top, offsetLeft: left } = el
      const to: Edges = el.matches('.dp-duo ~ *') ? [under, 0, 0, 0] : [top, left + el.offsetWidth, top + el.offsetHeight, left]
      const card = cards.get(id) ?? { from: to, to, moves: [] }
      if (to.some((edge, i) => edge !== card.to[i])) {
        const from = seen(card)
        for (const animation of card.moves) animation.cancel()
        now.set(id, { from, to, moves: still ? [] : move(el, from, to) })
      } else now.set(id, card)
    }
    cards = now
  }
  look()
  const changes = new MutationObserver(look)
  changes.observe(page, { childList: true, subtree: true, characterData: true, attributes: true })
  const sizes = new ResizeObserver(look)
  sizes.observe(page)
  return () => {
    changes.disconnect()
    sizes.disconnect()
  }
}
