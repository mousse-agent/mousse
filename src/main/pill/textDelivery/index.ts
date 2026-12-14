import { setTimeout } from 'node:timers/promises'
import type { NonEmptyPaste, PasteResult, UndoHandle, UndoResult } from '../../../shared/pillTextDelivery'
import { systemClipboard, type ClipboardSnapshot } from '../../clipboard/systemClipboard'
import { pressKeys } from './keys'

// The receiving app reads the clipboard asynchronously. The timer is a best effort.
const PASTE_SETTLE_MS = 500

let pending: Promise<unknown> = Promise.resolve()
let lastPaste: UndoHandle | undefined

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = pending.then(operation)
  pending = next.catch(() => undefined)
  return next
}

async function trySnapshot(): Promise<ClipboardSnapshot | undefined> {
  try {
    return await systemClipboard().snapshot()
  } catch {
    return undefined
  }
}

/** Sends Paste to the app in front. The result retains the text for Copy even if the app never reads it. */
export function pasteText(text: string): Promise<PasteResult> {
  if (!text) return Promise.resolve({ status: 'empty' })
  return serialize<NonEmptyPaste>(async () => {
    lastPaste = undefined
    const clipboard = systemClipboard()
    const previous = await trySnapshot()
    try {
      await clipboard.writeText(text)
      if (!(await clipboard.stillOurText(text))) return { status: 'failed', reason: 'clipboard-write-failed' }
    } catch {
      return { status: 'failed', reason: 'clipboard-write-failed' }
    }
    const keys = await pressKeys({ paste: true })
    if (keys.status === 'refused') {
      try {
        if (!(await clipboard.stillOurText(text))) return { status: 'failed', reason: 'clipboard-changed' }
      } catch {
        return { status: 'failed', reason: 'clipboard-read-failed' }
      }
      return { ...keys, status: 'copied' }
    }

    const undo = { target: keys.target }
    lastPaste = undo
    if (!previous) return { status: 'sent', undo, clipboard: 'restore-skipped' }
    await setTimeout(PASTE_SETTLE_MS)
    try {
      // A copy made while Paste was settling belongs to the user.
      if (!(await clipboard.stillOurText(text))) return { status: 'sent', undo, clipboard: 'changed' }
      await clipboard.restore(previous)
      return { status: 'sent', undo, clipboard: 'restored' }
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
