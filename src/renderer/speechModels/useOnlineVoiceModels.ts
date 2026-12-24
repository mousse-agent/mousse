import { useEffect, useState } from 'react'
import type { VoiceAbility, VoiceModel } from '../../shared/voiceModels'
import { refreshLocalModels } from '../lib/localModels'
import { onProviderListingsChanged, useProviderSnapshotsStore } from '../lib/providerSnapshots'
import { onlineVoiceModels } from './onlineVoiceModels'

/** `onlineVoiceModels`, kept current while shown; null until the first load finishes. */
export function useOnlineVoiceModels(what: keyof VoiceAbility): VoiceModel[] | null {
  const [models, setModels] = useState<VoiceModel[] | null>(null)
  useEffect(() => {
    let disposed = false
    // Only the newest read is kept: an older, slower one never overwrites it.
    let latest = 0
    const load = (): void => {
      const request = ++latest
      onlineVoiceModels(what)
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
    void refreshLocalModels(useProviderSnapshotsStore.getState().scopes.device?.snapshots).then(() => {
      if (!disposed) load()
    })
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [what])
  return models
}
