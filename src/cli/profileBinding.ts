import type { LocalMmsClient } from '../mms/protocol/client'
import type { ProfilePublicDto } from '../shared/profiles/types'

export async function bindDaemonProfile(
  client: Pick<LocalMmsClient, 'request'>,
  profile?: string
): Promise<{ profile: ProfilePublicDto; epoch: number }> {
  const selected = profile ?? (await client.request<{ defaultProfileId: string }>('profiles.status')).defaultProfileId
  return client.request('profiles.bind', { profile: selected })
}
