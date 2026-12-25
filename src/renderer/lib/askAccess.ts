import { showToast } from '../components/ui/Toast'
import { refreshComputers, useComputersStore } from './computers'
import { readableError } from './errorText'
import { askable, levelThere } from './levelThere'
import { LEVEL_WORDS } from './people'
import type { Device } from './netDevices'

export const ASK_FULL = `Ask for ${LEVEL_WORDS.full}`

/**
 * How it stands with asking another computer's owner for Full, wherever something was refused there: it can be asked
 * for, the request waits, or it has been given. Undefined where there is nothing to ask over (offline, or a computer of
 * the older network).
 */
export type AskFull = 'ask' | 'waiting' | 'given'

export function askFullOf(device: Pick<Device, 'there'> | undefined): AskFull | undefined {
  const there = device?.there
  if (!there) return undefined
  if (there.ask.state === 'waiting') return 'waiting'
  if (there.kind === 'level' && levelThere(there) === 'full') return 'given'
  return askable(there).includes('full') ? 'ask' : undefined
}

const deviceOf = (node: string): Device | undefined => useComputersStore.getState().devices.find((device) => device.node === node)

/** Follows it while a refusal shows. */
export const useAskFull = (node: string | undefined): AskFull | undefined =>
  useComputersStore((state) => (node ? askFullOf(state.devices.find((device) => device.node === node)) : undefined))

/** Sends the request; its owner answers it there. A failure is said in a toast. */
export async function askForFull(node: string): Promise<boolean> {
  try {
    await window.mousse.platformRequest.request('netEngine.access.ask', { node, level: 'full' })
    void refreshComputers()
    return true
  } catch (error) {
    showToast({ message: `Could not ask · ${readableError(error, 'Something went wrong')}`, tone: 'error' })
    return false
  }
}

/** The computer that refused because its owner gave this one too little, where more would help (`RefusalReason`). */
export function refusedBy(error: unknown): string | undefined {
  const details = error && typeof error === 'object' ? (error as { details?: { reason?: unknown; node?: unknown } }).details : undefined
  return typeof details?.node === 'string' && (details.reason === 'off' || details.reason === 'read_only') ? details.node : undefined
}

/** The way on in a toast about such a refusal: one press asks, and says that it did. */
export function askFullAction(error: unknown): { label: string; run: () => void } | undefined {
  const node = refusedBy(error)
  const device = node ? deviceOf(node) : undefined
  if (!device || askFullOf(device) !== 'ask') return undefined
  return {
    label: ASK_FULL,
    run: () => void askForFull(device.node).then((sent) => sent && showToast({ message: `Asked ${device.name} for ${LEVEL_WORDS.full}`, tone: 'success' }))
  }
}
