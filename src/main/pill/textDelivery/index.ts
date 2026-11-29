import { clipboard } from 'electron'
import { setTimeout } from 'node:timers/promises'
import { clipboardHasPlainText, readClipboard } from './clipboard'
import { pressKeys, type KeyFailure } from './keys'

// The receiving app reads the clipboard asynchronously. The timer is a best effort.
const PASTE_SETTLE_MS = 500

export type UndoHandle = { readonly target: string }

type NonEmptyPaste =
  | { status: 'sent'; undo: UndoHandle; clipboard: 'restored' | 'partially-restored' | 'changed' | 'restore-failed' }
  | ({ status: 'copied' } & (KeyFailure | { reason: 'clipboard-read-failed' }))
  | { status: 'failed'; reason: 'clipboard-write-failed' | 'clipboard-read-failed' | 'clipboard-changed' }

export type PasteResult =
  | (NonEmptyPaste & { text: string })
  | { status: 'empty' }

export type UndoResult =
  | { status: 'sent' }
  | ({ status: 'refused' } & (KeyFailure | { reason: 'expired-undo' }))

let pending: Promise<unknown> = Promise.resolve()
let lastPaste: UndoHandle | undefined

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = pending.then(operation)
  pending = next.catch(() => undefined)
  return next
}

function tryReadClipboard(): ReturnType<typeof readClipboard> | undefined {
  try {
    return readClipboard()
  } catch {
    return undefined
  }
}

/** Sends Paste to the app in front. The result retains the text for Copy even if the app never reads it. */
export function pasteText(text: string): Promise<PasteResult> {
  if (!text) return Promise.resolve({ status: 'empty' })
  return serialize<NonEmptyPaste>(async () => {
    lastPaste = undefined
    const previous = tryReadClipboard()
    try {
      clipboard.writeText(text)
      if (!clipboardHasPlainText(text)) return { status: 'failed', reason: 'clipboard-write-failed' }
    } catch {
      return { status: 'failed', reason: 'clipboard-write-failed' }
    }
    if (!previous) return { status: 'copied', reason: 'clipboard-read-failed' }

    const keys = await pressKeys({ paste: true })
    if (keys.status === 'refused') {
      try {
        if (!clipboardHasPlainText(text)) return { status: 'failed', reason: 'clipboard-changed' }
      } catch {
        return { status: 'failed', reason: 'clipboard-read-failed' }
      }
      return { ...keys, status: 'copied' }
    }

    const undo = { target: keys.target }
    lastPaste = undo
    await setTimeout(PASTE_SETTLE_MS)
    try {
      // A copy made while Paste was settling belongs to the user.
      if (!clipboardHasPlainText(text)) return { status: 'sent', undo, clipboard: 'changed' }
      if (Object.keys(previous.data).length) clipboard.write(previous.data)
      else clipboard.clear()
      return { status: 'sent', undo, clipboard: previous.partial ? 'partially-restored' : 'restored' }
    } catch {
      return { status: 'sent', undo, clipboard: 'restore-failed' }
    }
  }).then((result) => ({ ...result, text }))
}

/** The helper checks that the paste target is still in front before it posts Undo. */
export function undoPaste(undo: UndoHandle): Promise<UndoResult> {
  return serialize(async () => {
    if (undo !== lastPaste) return { status: 'refused', reason: 'expired-undo' }
    const keys = await pressKeys({ undo: undo.target })
    if (keys.status === 'refused') return keys
    lastPaste = undefined
    return { status: 'sent' }
  })
}
