import type { PlatformRequestApi } from '../../shared/platform'
import type { BotSecretAnswered } from '../../shared/bots/personal/methods'
import type { SecretEntryView, SecretKeep, SecretRequestView } from '../../shared/secretRequests'
import type { SecformAudience, SecformExpiry, SecformValue, SecretShareView } from '../../shared/secform'

/** The secret methods (#595) a window calls. Replies never hold a value. */
export interface SecretsClient {
  requests(threadId: string): Promise<SecretRequestView[]>
  /** Save securely: the value is sent once, to the daemon of this computer, and the name it was kept under comes back. */
  answer(threadId: string, requestId: string, value: string, keep: SecretKeep): Promise<{ name: string }>
  useSaved(threadId: string, requestId: string): Promise<{ name: string }>
  decline(threadId: string, requestId: string): Promise<void>
  list(): Promise<SecretEntryView[]>
  remove(name: string): Promise<void>
  /**
   * `/secform`'s Save securely: the values are sent once, to the computer that runs the thread (over the encrypted link
   * when that is another computer), apart from their names; the chip's view comes back, names only.
   */
  share(input: { threadId: string; fields: SecformValue[]; expiry: SecformExpiry; singleUse: boolean; audience?: SecformAudience }): Promise<SecretShareView>
  shares(threadId: string): Promise<SecretShareView[]>
  revokeShare(threadId: string, shareId: string): Promise<SecretShareView>
}

/** The open secret cards alone: a thread's, or those of a bot of another computer. */
export type SecretCardsClient = Pick<SecretsClient, 'requests' | 'answer' | 'useSaved' | 'decline'>

/** The same cards of a bot of another computer, answered there over the encrypted link: its qualified id in a thread id's place. */
export function createBotSecretCards(transport: PlatformRequestApi): SecretCardsClient {
  const answer = async (method: 'answer' | 'useSaved' | 'decline', params: Record<string, unknown>): Promise<{ name: string }> => {
    const reply = await transport.request<BotSecretAnswered>(`bots.secrets.requests.${method}`, params)
    if (!reply.ok) throw new Error(reply.error)
    return { name: reply.name ?? '' }
  }
  return {
    requests: async (botId) => (await transport.request<{ requests: SecretRequestView[] }>('bots.secrets.requests.list', { botId })).requests,
    answer: (botId, requestId, value, keep) => answer('answer', { botId, requestId, value, keep }),
    useSaved: (botId, requestId) => answer('useSaved', { botId, requestId }),
    decline: async (botId, requestId) => { await answer('decline', { botId, requestId }) }
  }
}

export function createSecretsClient(transport: PlatformRequestApi): SecretsClient {
  return {
    requests: async (threadId) => (await transport.request<{ requests: SecretRequestView[] }>('secrets.requests.list', { threadId })).requests,
    answer: (threadId, requestId, value, keep) => transport.request<{ name: string }>('secrets.requests.answer', { threadId, requestId, value, keep }),
    useSaved: (threadId, requestId) => transport.request<{ name: string }>('secrets.requests.useSaved', { threadId, requestId }),
    decline: async (threadId, requestId) => { await transport.request('secrets.requests.decline', { threadId, requestId }) },
    list: async () => (await transport.request<{ secrets: SecretEntryView[] }>('secrets.list', {})).secrets,
    remove: async (name) => { await transport.request('secrets.delete', { name }) },
    share: async ({ threadId, fields, expiry, singleUse, audience }) => (await transport.request<{ share: SecretShareView }>('secrets.share', {
      threadId,
      fields: fields.map(({ name, label }) => ({ name, ...(label ? { label } : {}) })),
      values: fields.map((field) => field.value),
      expiry,
      singleUse,
      // Another computer's thread takes no audience: its secrets are for that thread.
      ...(audience && audience.kind !== 'thread' ? { audience } : {})
    })).share,
    shares: async (threadId) => (await transport.request<{ shares: SecretShareView[] }>('secrets.shares.list', { threadId })).shares,
    revokeShare: async (threadId, shareId) => (await transport.request<{ share: SecretShareView }>('secrets.shares.revoke', { threadId, shareId })).share
  }
}
