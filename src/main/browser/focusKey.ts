/**
 * Where the keyboard is in a tab, as one key (`NativeTabs.focus`): the main page's count of focus moves, and while a
 * frame of another site has the keyboard, that frame (its process and frame host), its document's own token and its
 * count. The token is new in every document, so a new document in the same frame host (a card form's next step, whose
 * count starts again) never repeats a key an earlier document gave.
 */
export function focusKey(mainCount: number, frame?: { processId: number; routingId: number; doc: string; count: number }): string {
  return frame ? `${mainCount}|${frame.processId}:${frame.routingId}|${frame.doc}|${frame.count}` : String(mainCount)
}
