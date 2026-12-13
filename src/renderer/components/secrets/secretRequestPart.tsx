import { createContext, useContext, useMemo } from 'react'
import type { UIMessage } from 'ai'
import type { SecretKeep, SecretRequestView } from '../../../shared/secretRequests'
import { isTurnActivePhase, type TurnPhase } from '../../../shared/types'
import { parseQualifiedId } from '../../../shared/threadRef'
import { UNKNOWN_COMPUTER_NAME, useComputer } from '../../lib/computers'
import { Lock } from '../../lib/icons'
import { SecretRequestCard } from './SecretRequestCard'
import { SECRET_ELSEWHERE_HINT, answerSecretOn } from './SecretRequestRow'

/** A secret request waiting in the transcript (#595): the form sits in the turn that asked, after what it said. */
export const SECRET_REQUEST_PART = 'data-secret-request'

/**
 * A secret request of a thread another computer runs. The card and the value stay on that computer, so this one shows
 * only where to answer it, in the place the form would be.
 */
export interface SecretRequestElsewhere {
  requestId: string
  label: string
  /** The name of the computer that runs the thread. */
  answerOn: string
  createdAt?: string
}

/** What the transcript shows for an open secret request: the form, or where to answer it. */
export type ShownSecretRequest = SecretRequestView | SecretRequestElsewhere

const isElsewhere = (request: ShownSecretRequest): request is SecretRequestElsewhere => 'answerOn' in request

export function isSecretRequestPart(part: unknown): part is { type: typeof SECRET_REQUEST_PART; data: ShownSecretRequest } {
  return Boolean(part && typeof part === 'object' && (part as { type?: unknown }).type === SECRET_REQUEST_PART && (part as { data?: unknown }).data)
}

/** Whether the message is a secret request still waiting for the person. */
export function isWaitingSecretRequest(message: UIMessage | undefined): boolean {
  return isSecretRequestPart(message?.parts?.[0])
}

/**
 * The transcript with the thread's open secret requests at its end: each is being asked now, in the turn that is
 * waiting for it. The part holds the request as the card shows it, never a value.
 */
export function withSecretRequests(messages: UIMessage[], requests: readonly ShownSecretRequest[]): UIMessage[] {
  if (requests.length === 0) return messages
  return [
    ...messages,
    ...requests.map((request) => ({
      id: `secret:${request.requestId}`,
      role: 'assistant',
      ...(request.createdAt ? { createdAt: request.createdAt } : {}),
      parts: [{ type: SECRET_REQUEST_PART, data: request }]
    }) as unknown as UIMessage)
  ]
}

/** A tool call's name without its server (`mcp__mousse__secret_request`, `mousse.secret_request`: `secret_request`). */
function toolNameOf(part: Record<string, unknown>): string | undefined {
  const raw = part.type === 'dynamic-tool' ? part.toolName : typeof part.type === 'string' && part.type.startsWith('tool-') ? part.type.slice(5) : undefined
  return typeof raw === 'string' ? raw.split('__').pop()?.split('.').pop() : undefined
}

/**
 * The `secret_request` calls of the newest turn that have no result yet: what a thread another computer runs waits for.
 * Only the calls after the last message of the person count, so an older turn's request is never shown again.
 */
export function secretRequestsElsewhere(messages: readonly UIMessage[], answerOn: string): SecretRequestElsewhere[] {
  const out: SecretRequestElsewhere[] = []
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at]!
    if (message.role === 'user') break
    if (message.role !== 'assistant') continue
    const found: SecretRequestElsewhere[] = []
    for (const part of (message.parts ?? []) as unknown[]) {
      if (!part || typeof part !== 'object') continue
      const call = part as Record<string, unknown>
      if (toolNameOf(call) !== 'secret_request' || call.state === 'output-available' || call.state === 'output-error') continue
      const input = (call.input ?? {}) as { label?: unknown }
      const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : 'a secret'
      const createdAt = (message as { createdAt?: unknown }).createdAt
      found.push({
        requestId: typeof call.toolCallId === 'string' ? call.toolCallId : `${message.id}:${found.length}`,
        label,
        answerOn,
        ...(typeof createdAt === 'string' ? { createdAt } : {})
      })
    }
    out.unshift(...found)
  }
  return out
}

const NONE: SecretRequestElsewhere[] = []

/**
 * For a thread another computer runs (`node`): its turn's open secret requests, answered on that computer. Nothing is
 * asked of either computer: the turn's own calls say what it waits for, while it runs or waits on the person.
 */
export function useSecretRequestsElsewhere(node: string | undefined, messages: readonly UIMessage[], phase: TurnPhase | undefined): SecretRequestElsewhere[] {
  const computer = useComputer(node)
  const name = node ? computer?.name ?? UNKNOWN_COMPUTER_NAME : undefined
  const waiting = phase !== undefined && (isTurnActivePhase(phase) || phase === 'awaiting_input')
  return useMemo(() => (name && waiting ? secretRequestsElsewhere(messages, name) : NONE), [name, waiting, messages])
}

/** What answering a request in the transcript does; the chat that shows the thread provides it. */
export interface SecretRequestActions {
  save(request: SecretRequestView, value: string, keep: SecretKeep): Promise<void>
  useSaved(request: SecretRequestView): Promise<void>
  decline(request: SecretRequestView): Promise<void>
}

export const SecretRequestActionsContext = createContext<SecretRequestActions | null>(null)

/**
 * The form in the transcript; without a chat that can answer it (a read-only view), nothing. A request of another
 * computer's thread is a plain line saying where to answer it: no field, so a value is never typed here.
 */
export function SecretRequestInline({ request }: { request: ShownSecretRequest }) {
  const actions = useContext(SecretRequestActionsContext)
  // A thread another computer runs keeps the value there: the card names it.
  const node = 'answerOn' in request ? undefined : parseQualifiedId(request.threadId)?.node
  const computer = useComputer(node)
  const keptOn = node ? computer?.name ?? UNKNOWN_COMPUTER_NAME : undefined
  if (isElsewhere(request)) {
    return (
      <p className="secret-request-row" data-testid="secret-request-elsewhere" role="status" title={SECRET_ELSEWHERE_HINT}>
        <Lock size={13} aria-hidden="true" />
        <span className="secret-request-row-label">Asked for {request.label}</span>
        <span className="secret-request-row-line">{answerSecretOn(request.answerOn)}</span>
      </p>
    )
  }
  if (!actions) return null
  return (
    <SecretRequestCard
      inline
      request={request}
      keptOn={keptOn}
      onSave={(value, keep) => actions.save(request, value, keep)}
      onUseSaved={() => actions.useSaved(request)}
      onDecline={() => actions.decline(request)}
    />
  )
}
