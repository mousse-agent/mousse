import { Component, type MouseEvent, type ReactNode, type RefObject } from 'react'

/**
 * Selecting text in a transcript that is still being written: the view holds still for it (`watchReading`), the
 * selection survives the text around it being drawn again (`KeepSelection`), and a double- or triple-click takes the
 * whole snippet or paragraph (`selectSnippet`, `endInParagraph`).
 */

/** A second or third press lands on what the first was on: the view holds this long after each. */
const PRESS_HOLD_MS = 500
/** Presses that are not on words. */
const CONTROLS = 'button, input, textarea, select, summary, [role="button"]'

/**
 * Tells when the reader takes words from `transcript`: from a press on its text until a moment after the release, and
 * for as long as text of it is selected. What streams in must not move under the pointer or the selection meanwhile.
 */
export function watchReading(transcript: HTMLElement, onChange: (reading: boolean) => void): () => void {
  let pressed = false
  let reading = false
  let timer = 0
  const update = () => {
    const selection = document.getSelection()
    const next = pressed || Boolean(selection && !selection.isCollapsed && transcript.contains(selection.anchorNode))
    if (next !== reading) onChange((reading = next))
  }
  const down = (event: PointerEvent) => {
    const target = event.target as Element
    if (event.button !== 0 || event.pointerType === 'touch' || target === transcript || target.closest(CONTROLS) || getComputedStyle(target).userSelect === 'none') return
    window.clearTimeout(timer)
    pressed = true
    update()
  }
  const up = () => {
    if (!pressed) return
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      pressed = false
      update()
    }, PRESS_HOLD_MS)
  }
  transcript.addEventListener('pointerdown', down)
  window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', up, true)
  document.addEventListener('selectionchange', update)
  return () => {
    window.clearTimeout(timer)
    transcript.removeEventListener('pointerdown', down)
    window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', up, true)
    document.removeEventListener('selectionchange', update)
  }
}

const TEXT = '.an-markdown'

function textNodes(root: Element): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  return nodes
}

/** The selection as places in the words of the text it is in: that outlives the elements the words are drawn with. */
type SelectedWords = { block: Element; anchor: number; focus: number; words: string }

function selectedWords(root: Element | null): SelectedWords | null {
  const selection = document.getSelection()
  if (!root || !selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode || !root.contains(selection.anchorNode)) return null
  const at = selection.anchorNode
  const block = (at instanceof Element ? at : at.parentElement)?.closest(TEXT)
  if (!block?.contains(selection.focusNode)) return null
  const before = (node: Node, offset: number) => {
    const range = document.createRange()
    range.setStart(block, 0)
    range.setEnd(node, offset)
    return range.toString().length
  }
  const anchor = before(at, selection.anchorOffset)
  const focus = before(selection.focusNode, selection.focusOffset)
  return { block, anchor, focus, words: block.textContent!.slice(Math.min(anchor, focus), Math.max(anchor, focus)) }
}

/** Selects the words again where they are now: in the same text, or in the one drawn in its place. */
function selectWords(root: Element, saved: SelectedWords): void {
  const from = Math.min(saved.anchor, saved.focus)
  const to = Math.max(saved.anchor, saved.focus)
  const block = [saved.block, ...root.querySelectorAll(TEXT)].find((text) => text.isConnected && text.textContent!.slice(from, to) === saved.words)
  if (!block) return
  const nodes = textNodes(block)
  /** The start of the words is in the text node they begin in, their end in the one they end in. */
  const place = (offset: number, end: boolean): [Text, number] | undefined => {
    let left = offset
    for (const node of nodes) {
      if (end ? left <= node.length : left < node.length) return [node, left]
      left -= node.length
    }
    return undefined
  }
  const anchor = place(saved.anchor, saved.anchor > saved.focus)
  const focus = place(saved.focus, saved.focus > saved.anchor)
  if (anchor && focus) document.getSelection()?.setBaseAndExtent(...anchor, ...focus)
}

/**
 * Keeps the text selected inside `root` selected when what is in it is drawn again. React writes a growing paragraph
 * anew, and draws the posted reply in new elements: either way the browser lets the selection go.
 */
export class KeepSelection extends Component<{ root: RefObject<Element | null>; children: ReactNode }> {
  getSnapshotBeforeUpdate(): SelectedWords | null {
    return selectedWords(this.props.root.current)
  }
  componentDidUpdate(_props: unknown, _state: unknown, saved: SelectedWords | null): void {
    const root = this.props.root.current
    if (root && saved?.words && selectedWords(root)?.words !== saved.words) selectWords(root, saved)
  }
  render(): ReactNode {
    return this.props.children
  }
}

/** A double-click on inline code selects the whole of it: a path, a command or a name is one thing to copy. */
export function selectSnippet(event: MouseEvent<HTMLElement>): void {
  const code = (event.target as Element).closest('.an-md-code')
  if (code && event.currentTarget.contains(code)) document.getSelection()?.selectAllChildren(code)
}

/**
 * The browser ends a triple-click at the start of whatever follows the paragraph, so the selection of the newest one
 * would take in each paragraph that comes after it. It ends with the paragraph's own last word instead.
 */
export function endInParagraph(event: MouseEvent<HTMLElement>): void {
  const selection = document.getSelection()
  if (event.detail < 3 || !selection || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const last = textNodes(event.currentTarget).filter((node) => node.data.trim() && range.comparePoint(node, node.length) === 0).at(-1)
  if (last && last !== range.endContainer) selection.setBaseAndExtent(range.startContainer, range.startOffset, last, last.length)
}
