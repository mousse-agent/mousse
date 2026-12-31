import { useEffect, useState } from 'react'
import type { VoiceModel } from '../../shared/voiceModels'
import { refreshLocalModels } from '../lib/localModels'
import { onProviderListingsChanged, useProviderSnapshotsStore } from '../lib/providerSnapshots'
import { readVoiceModels } from './onlineVoiceModels'

// Listening and Speaking share one listing and subscription. Only the model browser refreshes servers.
export function useOnlineVoiceModels(browse = false): VoiceModel[] | null {
  const [models, setModels] = useState<VoiceModel[] | null>(null)
  useEffect(() => {
    let disposed = false
    // Only the newest read is kept: an older, slower one never overwrites it.
    let latest = 0
    const load = (): void => {
      const request = ++latest
      readVoiceModels(browse ? undefined : 'speech')
        .then((listed) => {
          if (!disposed && request === latest) setModels(listed)
        })
        .catch(() => {
          if (!disposed) setModels((current) => current ?? [])
        })
    }
    load()
    const unsubscribe = onProviderListingsChanged(load)
    // The person's own servers are asked again, as in the model picker: what they serve may have changed.
    if (browse) void refreshLocalModels(useProviderSnapshotsStore.getState().scopes.device?.snapshots).then(() => {
      if (!disposed) load()
    })
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [browse])
  return models
}
