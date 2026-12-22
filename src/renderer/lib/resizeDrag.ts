/**
 * A chat of 40 turns or fewer keeps every turn on the page, and each step of a divider drag wraps all of them again.
 * For the length of the drag, the turns out of sight keep the height they had and are not laid out; one that comes near
 * the view is drawn as usual. A windowed chat already draws only the turns near the view, so it is left alone.
 *
 * Returns what ends it: every turn is then laid out once at the final width. It does so in the next animation frame,
 * which runs after any waiting scroll event and right before the list lands on its end. Sooner, that scroll event would
 * find the chat grown and away from its end, and take it for the reader scrolling up.
 */
export function skipTurnsOutOfSight(root: ParentNode = document): () => void {
  const rows: Array<{ row: HTMLElement; height: number }> = []
  // Every size is read before the first style is written, so the page is laid out once.
  for (const list of root.querySelectorAll<HTMLElement>('.an-message-list:not([data-windowed])')) {
    const view = list.getBoundingClientRect()
    if (view.height === 0) continue
    for (const row of list.querySelectorAll<HTMLElement>('[data-turn-key]')) {
      const { top, bottom, height } = row.getBoundingClientRect()
      if (height > 0 && (bottom < view.top || top > view.bottom)) rows.push({ row, height })
    }
  }
  for (const { row, height } of rows) {
    row.style.containIntrinsicHeight = `${height}px`
    row.style.contentVisibility = 'auto'
  }
  return () => {
    requestAnimationFrame(() => {
      for (const { row } of rows) {
        row.style.contentVisibility = ''
        row.style.containIntrinsicHeight = ''
      }
    })
  }
}
