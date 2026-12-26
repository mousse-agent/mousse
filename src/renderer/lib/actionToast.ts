import { isToastShown, showToast, type ToastTone } from '../components/ui/Toast'
import { isComputerUnreached, localOnlyRefusal, type LocalOnlyRefusal } from '../../shared/bridge/computerErrors'
import { askFullAction } from './askAccess'
import { isSessionClosing, readableError } from './errorText'

/** The toast line for a failed action: "Could not archive · <the error's first line>". */
export function failureLine(verb: string, error: unknown): string {
  return `Could not ${verb} · ${readableError(error, 'Something went wrong')}`
}

/** The tone of a failed action's toast. A computer that is simply off is no fault of Mousse: its toast offers no Report. */
export function failureTone(error: unknown): ToastTone {
  return isComputerUnreached(error) ? 'paused' : 'error'
}

/** One toast per computer and refused method: a newer one takes the place of the one on screen. */
function localOnlyKey(refusal: Pick<LocalOnlyRefusal, 'node' | 'method'>): string {
  return `local-only:${refusal.node}:${refusal.method}`
}

/**
 * The same refusal again within this long is not shown again, so a read the window repeats does not stack toasts. Nor is
 * it while a toast for it is on screen: one that names the action, with its Retry, is never replaced by this one.
 */
export const LOCAL_ONLY_REPEAT_MS = 30_000
const localOnlyShown = new Map<string, number>()

/**
 * Shows that a call of this window reached something that happens only on the computer it is called on, with a thread
 * of another computer: "This happens on <computer>, not from here." Main sends it for every such call, whatever its
 * caller does with the failure (`app.onLocalOnlyRefusal`).
 */
export function showLocalOnlyRefusal(refusal: LocalOnlyRefusal, now = Date.now()): void {
  const key = localOnlyKey(refusal)
  const shown = localOnlyShown.get(key)
  if ((shown !== undefined && now - shown < LOCAL_ONLY_REPEAT_MS) || isToastShown(key)) return
  localOnlyShown.set(key, now)
  showToast({ message: refusal.message, tone: 'error', key })
}

/** Tests only: forgets which refusals were shown. */
export function resetLocalOnlyRefusalsForTests(): void {
  localOnlyShown.clear()
}

/**
 * Runs an action the person started and shows its failure as a toast, never only in the console.
 * `retry` adds a Retry button; pass it only when running the action again is safe (pin, archive,
 * rename). Refused by another computer's owner, it offers to ask for Full instead. Resolves to whether the action went through. A window that is closing shows nothing.
 */
export async function runWithToast(verb: string, run: () => Promise<unknown>, options: { retry?: boolean } = {}): Promise<boolean> {
  try {
    await run()
    return true
  } catch (error) {
    if (isSessionClosing(error)) return false
    // A refusal that names the computer already has its toast (`showLocalOnlyRefusal`): this one, which names the
    // action too, takes its place.
    const refusal = localOnlyRefusal(error)
    // It counts as shown: the same refusal soon after, as a read the window repeats, adds nothing.
    if (refusal) localOnlyShown.set(localOnlyKey(refusal), Date.now())
    const ask = askFullAction(error)
    showToast({
      message: failureLine(verb, error),
      tone: failureTone(error),
      ...(refusal ? { key: localOnlyKey(refusal) } : {}),
      ...(ask ? { action: ask } : options.retry ? { action: { label: 'Retry', run: () => void runWithToast(verb, run, options) } } : {})
    })
    return false
  }
}
