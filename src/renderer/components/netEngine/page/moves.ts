import { motionOff, scaleMotionMs } from '../../../lib/motion'

/**
 * Motion of the Devices page. A change never cuts: what is still there travels from where it was to where it belongs,
 * what is new fades in, and what left fades out where it stood.
 *
 * A part is followed by what it is, not by its element: `data-move="id"` names it, so a bot's face in the picker is the
 * same face as in the row before, even though React drew a new one. `data-move-as` says how it travels:
 * - nothing: it moves.
 * - `scale`: it moves and grows from its middle (a mark, a face).
 * - `size`: its box changes (a surface behind other content; it must be absolutely positioned).
 * - `card`: the same, and what stands on it, beside it in the page, travels along.
 * - `line`: it moves and stretches sideways.
 * - `clip`: its content is cut to the changing box of the surface behind it.
 * - `pop`: a popup, which travels from one button to the next with new words in it.
 * - `swap`: content that is replaced whole: the old fades out while the new fades in.
 *
 * `data-still` leaves everything inside it out. Nothing here changes what the page shows, only how it gets there, and
 * with motion off nothing moves.
 */

const MS = 420

/** How long a change takes here; 0 where nothing moves. */
export const movesMs = (): number => (typeof Element.prototype.animate === 'function' ? scaleMotionMs(MS) : 0)

const EASE = 'cubic-bezier(.32, .72, 0, 1)'

/** A place on the page, measured from the followed element's corner, or from the window's. */
export interface Place {
  left: number
  top: number
  width: number
  height: number
}

const midX = (at: Place) => at.left + at.width / 2
const midY = (at: Place) => at.top + at.height / 2
const lerp = (a: number, b: number, share: number) => a + (b - a) * share
const between = (from: Place, to: Place, share: number): Place => ({
  left: lerp(from.left, to.left, share),
  top: lerp(from.top, to.top, share),
  width: lerp(from.width, to.width, share),
  height: lerp(from.height, to.height, share)
})
const far = (a: Place, b: Place) =>
  Math.abs(a.left - b.left) + Math.abs(a.top - b.top) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height) > 0.5

const isGhost = (el: Element) => el instanceof HTMLElement && el.dataset.ghost !== undefined
const idOf = (el: Element) => (el instanceof HTMLElement ? el.dataset.move : undefined)
const asOf = (el: Element) => (el instanceof HTMLElement ? el.dataset.moveAs : undefined)
const scales = (el: Element) => asOf(el) === 'scale'
const isStill = (el: Element) => !!el.parentElement?.closest('[data-still]')

interface Move {
  from: Place
  to: Place
  animation: Animation
}

/** Follows `root`'s content until the returned function is called. */
export function followMoves(root: HTMLElement): () => void {
  if (typeof root.animate !== 'function') return () => undefined
  /** Where everything is without motion, as of the last change. */
  let places = new Map<Element, Place>()
  let named = new Map<string, Place>()
  let moves = new Map<string, Move>()
  /** What travels along with a card, and from how far. */
  let aboard = new Map<Element, { by: readonly [number, number]; animation: Animation }>()
  let running: Animation[] = []
  let hold: Animation | undefined

  const measure = () => {
    const at = root.getBoundingClientRect()
    places = new Map()
    named = new Map()
    const visit = (parent: Element) => {
      for (const el of parent.children) {
        if (isGhost(el)) continue
        const box = el.getBoundingClientRect()
        const place = { left: box.left - at.left, top: box.top - at.top, width: box.width, height: box.height }
        places.set(el, place)
        const id = idOf(el)
        if (id && (place.width || place.height)) named.set(id, place)
        if (!(el instanceof SVGElement)) visit(el)
      }
    }
    visit(root)
  }
  const stop = () => {
    for (const animation of running) animation.cancel()
    running = []
    moves = new Map()
    aboard = new Map()
  }
  const busy = () => running.some((animation) => animation.playState === 'running')

  const observer = new MutationObserver((records) => changed(records))
  /** Our own changes to the page are no news to the observer. */
  const quietly = (write: () => void) => {
    const waiting = observer.takeRecords()
    write()
    observer.takeRecords()
    if (waiting.length) changed(waiting)
  }

  function changed(records: readonly MutationRecord[]): void {
    if (motionOff()) {
      stop()
      measure()
      return
    }
    const came = new Set<Element>()
    const left = new Map<Element, Element>()
    for (const { addedNodes, removedNodes, target } of records) {
      for (const node of addedNodes) if (node instanceof Element && !isGhost(node)) came.add(node)
      for (const node of removedNodes) if (node instanceof Element && !isGhost(node)) left.set(node, target as Element)
    }
    for (const el of came) {
      if (!el.isConnected || places.has(el) || isStill(el) || !root.contains(el)) came.delete(el)
      else for (let up = el.parentElement; up && up !== root; up = up.parentElement) if (came.has(up)) came.delete(el)
    }
    for (const [el, host] of left) if (el.isConnected || !places.has(el) || !root.contains(host) || host.closest('[data-still], svg')) left.delete(el)

    // Where each part is seen now, part of the way there while it still moves.
    const seen = new Map(named)
    const progress = (animation: Animation) => animation.effect?.getComputedTiming().progress ?? 1
    if (aboard.size)
      for (const [el, place] of places) {
        const id = idOf(el)
        if (!id || !named.has(id)) continue
        for (let up: Element | null = el; up && up !== root; up = up.parentElement) {
          const ride = aboard.get(up)
          if (!ride) continue
          const share = 1 - progress(ride.animation)
          seen.set(id, { ...place, left: place.left + ride.by[0] * share, top: place.top + ride.by[1] * share })
          break
        }
      }
    for (const [id, { from, to, animation }] of moves) seen.set(id, between(from, to, progress(animation)))
    const before = places
    const targets = named
    const paused = running.filter((animation) => animation.playState === 'running').map((animation) => [animation, animation.currentTime] as const)
    const were = moves
    const rode = aboard
    const tall = root.offsetHeight
    stop()
    measure()
    const settled = targets.size === named.size && [...named].every(([id, place]) => targets.has(id) && !far(targets.get(id)!, place))
    if (settled && !came.size && !left.size) {
      // Nothing went anywhere: what still moved goes on.
      moves = were
      aboard = rode
      running = paused.map(([animation, time]) => {
        animation.play()
        animation.currentTime = time
        return animation
      })
      return
    }
    quietly(() => play({ came, left, before, seen, tall }))
  }

  function play({ came, left, before, seen, tall }: { came: Set<Element>; left: Map<Element, Element>; before: Map<Element, Place>; seen: Map<string, Place>; tall: number }): void {
    const duration = scaleMotionMs(MS)
    const run = (el: Element, frames: Keyframe[], options: KeyframeAnimationOptions = {}) => {
      const animation = el.animate(frames, { duration, easing: EASE, ...options })
      running.push(animation)
      return animation
    }
    const parts = [...places].flatMap(([el, to]) => {
      const id = idOf(el)
      const from = id && named.has(id) ? seen.get(id) : undefined
      return id && from && !isStill(el) ? [{ el: el as HTMLElement, id, to, from }] : []
    })

    // How far each moving part travels. What is inside it travels along, and only adds what is left.
    const travel = new Map<Element, readonly [number, number]>()
    for (const { el, from, to } of parts) {
      const as = asOf(el)
      if (as === 'scale') travel.set(el, [midX(from) - midX(to), midY(from) - midY(to)])
      else if (!as || as === 'pop' || as === 'swap') travel.set(el, [midX(from) - midX(to), from.top - to.top])
    }
    for (const { el, from, to } of parts) {
      const by = [from.left - to.left, from.top - to.top] as const
      if (asOf(el) !== 'card' || Math.abs(by[0]) + Math.abs(by[1]) <= 0.5) continue
      for (const beside of el.parentElement!.children) {
        if (beside === el || isGhost(beside) || travel.has(beside)) continue
        travel.set(beside, by)
        aboard.set(beside, { by, animation: run(beside, [{ transform: `translate(${by.join('px, ')}px)` }, { transform: 'none' }]) })
      }
    }
    const carried = (start: Element | null): readonly [number, number] => {
      for (let up = start; up && up !== root; up = up.parentElement) if (travel.has(up)) return travel.get(up)!
      return [0, 0]
    }

    for (const { el, id, from, to } of parts) {
      if (!far(from, to)) continue
      const as = asOf(el)
      let animation: Animation | undefined
      if (as === 'card') {
        // It goes there the same way as what stands on it, so a busy moment can't pull the two apart.
        const box = ({ width, height }: Place) => ({ width: `${width}px`, height: `${height}px`, right: 'auto', bottom: 'auto' })
        run(el, [box(from), box(to)])
        animation = run(el, [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }])
      } else if (as === 'size') {
        const host = el.offsetParent && places.get(el.offsetParent)
        const at = host ?? { left: 0, top: 0 }
        const box = (place: Place) => ({
          left: `${place.left - at.left}px`,
          top: `${place.top - at.top}px`,
          width: `${place.width}px`,
          height: `${place.height}px`,
          right: 'auto',
          bottom: 'auto'
        })
        animation = run(el, [box(from), box(to)])
      } else if (as === 'clip') {
        const round = `round ${getComputedStyle(el).borderRadius}`
        animation = run(el, [
          {
            clipPath: `inset(${from.top - to.top}px ${to.left + to.width - from.left - from.width}px ${to.top + to.height - from.top - from.height}px ${from.left - to.left}px ${round})`
          },
          { clipPath: `inset(0px 0px 0px 0px ${round})` }
        ])
      } else if (as === 'line') {
        if (to.width)
          animation = run(el, [
            { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scaleX(${from.width / to.width})` },
            { transform: 'none' }
          ])
      } else {
        const [x, y] = travel.get(el)!
        const [alongX, alongY] = carried(el.parentElement)
        const rest = getComputedStyle(el).transform
        const own = rest === 'none' ? '' : ` ${rest}`
        const scale = as === 'scale' && to.width ? ` scale(${from.width / to.width})` : ''
        if (Math.abs(x - alongX) + Math.abs(y - alongY) > 0.5 || scale)
          animation = run(el, [{ transform: `translate(${x - alongX}px, ${y - alongY}px)${own}${scale}` }, { transform: own || 'none' }])
        if (as === 'pop' && Math.abs(from.height - to.height) > 0.5) run(el, [{ height: `${from.height}px` }, { height: `${to.height}px` }])
      }
      if (animation) moves.set(id, { from, to, animation })
    }

    // What is new fades in around the parts that travel through it.
    const rides = (el: Element) => scales(el) && seen.has(idOf(el)!)
    const enter = (el: Element): void => {
      if (rides(el)) return
      const id = idOf(el)
      const as = asOf(el)
      if (id && seen.has(id) && as !== 'pop' && as !== 'swap') return
      if ([...el.querySelectorAll('[data-move-as="scale"]')].some(rides)) {
        for (const child of el.children) enter(child)
        return
      }
      const known = !!id && seen.has(id)
      if (as === 'pop')
        return void (known
          ? el.firstElementChild && run(el.firstElementChild, [{ opacity: 0 }, { opacity: 1 }], { duration: scaleMotionMs(220), delay: scaleMotionMs(60), fill: 'backwards' })
          : popIn(el))
      const slide = !known && !travel.has(el) && !el.matches('.dp-tx, i, img, svg') && getComputedStyle(el).transform === 'none'
      run(el, [{ opacity: 0, ...(slide ? { transform: 'translateY(6px)' } : {}), offset: 0 }], {
        duration: scaleMotionMs(280),
        delay: scaleMotionMs(80),
        easing: 'ease-out',
        fill: 'backwards'
      })
    }
    const popIn = (el: Element) => {
      const rest = getComputedStyle(el).transform
      const own = rest === 'none' ? '' : rest
      run(
        el,
        [
          { opacity: 0, transform: `${own} perspective(520px) rotateX(-34deg) scale(.95)` },
          { opacity: 1, transform: `${own} perspective(520px) rotateX(0deg) scale(1)` }
        ],
        { duration: scaleMotionMs(300), easing: 'cubic-bezier(.2, .9, .3, 1.2)' }
      )
    }
    for (const el of came) enter(el)

    // What left stays for a moment where it stood, out of reach, and fades.
    for (const [el, host] of left) {
      if (!(el instanceof HTMLElement)) continue
      const from = before.get(el)!
      const id = idOf(el)
      const next = id && named.has(id) && asOf(el) === 'pop' ? parts.find((part) => part.id === id)?.el : undefined
      if (next && el.firstElementChild instanceof HTMLElement) {
        // The popup went on to another button: only its old words fade.
        fade(el.firstElementChild, next, 'position:absolute;inset:12px 13px auto')
        continue
      }
      if (!from.width || !from.height || (id && named.has(id) && asOf(el) !== 'swap')) continue
      const base = getComputedStyle(host).position === 'static' ? ((host as HTMLElement).offsetParent ?? root) : host
      const at = places.get(base) ?? { left: 0, top: 0 }
      const [x, y] = carried(host)
      for (const part of el.querySelectorAll<HTMLElement>('[data-move-as="scale"]')) if (named.has(idOf(part)!)) part.style.visibility = 'hidden'
      fade(
        el,
        host,
        `position:absolute;margin:0;transform:none;grid-area:auto;right:auto;bottom:auto;min-width:0;min-height:0;max-width:none;` +
          `left:${from.left - at.left - x}px;top:${from.top - at.top - y}px;width:${from.width}px;height:${from.height}px`
      )
    }

    // A page that got shorter shrinks once everything is in place, so what is under the pointer stays there.
    if (tall > root.offsetHeight + 1) {
      root.style.minHeight = `${tall}px`
      const mine = (hold = run(root, []))
      const release = () => {
        if (hold === mine) quietly(() => root.style.removeProperty('min-height'))
      }
      mine.finished.then(release, release)
    }
  }

  function fade(el: HTMLElement, host: Element, style: string): void {
    el.dataset.ghost = ''
    el.inert = true
    el.setAttribute('aria-hidden', 'true')
    el.style.cssText += `;pointer-events:none;${style}`
    host.append(el)
    const gone = () => quietly(() => el.remove())
    el.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], { duration: scaleMotionMs(120), easing: 'ease-out', fill: 'forwards' }).finished.then(gone, gone)
  }

  // Between two changes the page may shift by itself (a narrower window, a picture that loaded): nothing travels for that.
  const again = () => {
    if (!busy()) measure()
  }
  let width = root.clientWidth
  const resize = new ResizeObserver(() => {
    if (root.clientWidth !== width) {
      width = root.clientWidth
      stop()
    }
    again()
  })
  measure()
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true })
  resize.observe(root)
  root.addEventListener('pointerdown', again, true)
  root.addEventListener('keydown', again, true)
  return () => {
    observer.disconnect()
    resize.disconnect()
    root.removeEventListener('pointerdown', again, true)
    root.removeEventListener('keydown', again, true)
    stop()
  }
}
