import { useMemo } from 'react'
import { createSecretsClient } from '../../services/secretsClient'
import { usePendingSecretRequests } from '../../hooks/usePendingSecretRequests'
import { SecretRequestCard } from '../secrets/SecretRequestCard'
import { NeedsYouItem } from './BotNeedsYouSlot'

/**
 * The private cards a bot's `secret_request` opened ("use secrets you give it"): filed under its chat thread whichever
 * of its turns asked, and shown in its chat's needs-you slot, where the owner types the secret or picks a saved one. The value
 * goes only to this computer's daemon; the bot gets its name.
 */
export function BotSecretRequests({ homeThreadId, botName }: { homeThreadId: string | undefined; botName?: string }) {
  const client = useMemo(() => createSecretsClient(window.mousse?.platformRequest), [])
  const { requests, refresh } = usePendingSecretRequests(homeThreadId, client)
  // Each card is one item of the chat's needs-you slot.
  return <>
    {requests.map((request) => <NeedsYouItem key={request.requestId} itemKey={`secret:${request.requestId}`}>
      <div className="bot-secret-requests">
        <SecretRequestCard
          request={request}
          inline
          botName={botName}
          onSave={async (value, keep) => { await client.answer(request.threadId, request.requestId, value, keep); refresh() }}
          onUseSaved={async () => { await client.useSaved(request.threadId, request.requestId); refresh() }}
          onDecline={async () => { await client.decline(request.threadId, request.requestId); refresh() }}
        />
      </div>
    </NeedsYouItem>)}
  </>
}
