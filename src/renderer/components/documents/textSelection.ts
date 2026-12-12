/**
 * A selection of a page's text, kept while the page's text layer is drawn anew (a zoom, a new size, full screen): as
 * offsets into the layer's text, which the new layer has the same.
 */

/** The selection within a text layer, as offsets into its text; none when it is not wholly in it. */
export function selectionIn(host: HTMLElement): { start: number; end: number } | null {
  const selection = typeof window !== 'undefined' ? window.getSelection() : null
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  if (!host.contains(range.startContainer) || !host.contains(range.endContainer)) return null
  const offset = (node: Node, within: number): number => {
    const before = document.createRange()
    before.selectNodeContents(host)
    before.setEnd(node, within)
    return before.toString().length
  }
  return { start: offset(range.startContainer, range.startOffset), end: offset(range.endContainer, range.endOffset) }
}

/** Selects the text between two offsets into a text layer's text. */
export function selectAgain(host: HTMLElement, at: { start: number; end: number }): void {
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  let seen = 0
  let start: { node: Node; offset: number } | null = null
  let end: { node: Node; offset: number } | null = null
  for (let node = walker.nextNode(); node && !end; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    if (!start && at.start <= seen + length) start = { node, offset: at.start - seen }
    if (start && at.end <= seen + length) end = { node, offset: at.end - seen }
    seen += length
  }
  const selection = window.getSelection()
  if (!start || !end || !selection) return
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  selection.removeAllRanges()
  selection.addRange(range)
}

/**
 * Selects the kept text again, unless the reader has since selected something else: a newer selection is theirs.
 * Returns whether it did.
 */
export function restoreSelection(host: HTMLElement, kept: { start: number; end: number }): boolean {
  const now = typeof window !== 'undefined' ? window.getSelection() : null
  if (now && now.rangeCount > 0 && !now.isCollapsed) return false
  selectAgain(host, kept)
  return true
}

/** Runs a change to a text layer's nodes (Find's marks) and selects the same text again if the change moved it. */
export function keepSelectionAround(host: HTMLElement, change: () => void): void {
  const before = selectionIn(host)
  change()
  if (!before) return
  const after = selectionIn(host)
  if (after?.start !== before.start || after?.end !== before.end) selectAgain(host, before)
}
