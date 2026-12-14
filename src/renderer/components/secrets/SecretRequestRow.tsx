import { createContext, useContext } from 'react'
import type { CustomToolRendererProps } from '../../chat/components/agent-elements/types'
import { useAppStore } from '../../stores/appStore'
import { UNKNOWN_COMPUTER_NAME, useComputer } from '../../lib/computers'
import { Lock } from '../../lib/icons'
import { SECRET_REQUEST_WAITING_TEXT, secretNameInResult } from '../../../shared/secretRequests'

/** The name a `secret_request` result says the secret is kept under; the result never holds the value. */
export function secretNameFromResult(output: unknown): string | undefined {
  return secretNameInResult(resultText(output))
}

function resultText(output: unknown): string {
  return typeof output === 'string' ? output : Array.isArray(output) ? output.map((part) => (part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : String(part))).join(' ') : ''
}

/** Where a secret of a thread another computer runs is answered: the card is there, and the value never comes here. */
export const SECRET_ELSEWHERE_HINT = 'The secret is typed and kept on the computer that runs this thread.'
export const answerSecretOn = (computer: string): string => `Answer it on ${computer}.`

/**
 * Whether another computer's thread on screen has its cards answered there: its Mousse is too old to answer them from
 * here. Without a chat that says (a read-only view), they are.
 */
export const SecretCardsElsewhereContext = createContext(true)

/** The computer that runs the open thread, by name, when its cards are answered there; null otherwise. */
function useOpenThreadComputerName(): string | null {
  const node = useAppStore((state) => state.threads.find((thread) => thread.id === state.activeThreadId)?.node)
  const computer = useComputer(node)
  const elsewhere = useContext(SecretCardsElsewhereContext)
  return node && elsewhere ? computer?.name ?? UNKNOWN_COMPUTER_NAME : null
}

/**
 * A `secret_request` in the transcript (#595). While it waits, it says where to answer: the card above the composer on
 * the computer that runs the thread. A thread another computer runs shows no card here, so the row names that computer.
 */
export function SecretRequestRow({ input, output, status }: CustomToolRendererProps) {
  const computer = useOpenThreadComputerName()
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : 'a secret'
  const waiting = status === 'pending' || status === 'streaming'
  const name = secretNameFromResult(output)
  // The agent stopped waiting and carried on. The card may since have been answered, so the row says only what happened.
  const leftOpen = !waiting && resultText(output).startsWith(SECRET_REQUEST_WAITING_TEXT.slice(0, 17))
  const line = waiting
    ? computer ? answerSecretOn(computer) : 'Waiting for you: enter it in the card above the message box.'
    : leftOpen ? 'Not answered in time. The agent carried on and hears when you answer.'
    : status === 'success' && name ? `Given. Kept out of the chat as ${name}.` : 'Not given. Nothing was stored.'
  return (
    <p className="secret-request-row" data-testid="secret-request-row" role="status" title={waiting && computer ? SECRET_ELSEWHERE_HINT : undefined}>
      <Lock size={13} aria-hidden="true" />
      <span className="secret-request-row-label">Asked for {label}</span>
      <span className="secret-request-row-line">{line}</span>
    </p>
  )
}
