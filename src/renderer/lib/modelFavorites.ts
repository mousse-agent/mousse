import { useCallback, useMemo } from 'react'
import type { ModelPrefsPatch } from '../../shared/harness/types'
import type { ModelFamily } from '../../shared/modelVariants'
import {
  DEVICE_SCOPE,
  applySnapshot,
  currentProfileBinding,
  isCurrentProfileBinding,
  modelPrefsByInstance,
  useProviderSnapshots,
  type ProfileBinding
} from './providerSnapshots'
import { providersApi } from './providersComputer'

/** A family is a favorite when any of its models is. */
function isFamilyFavorite(family: ModelFamily, favorites: ReadonlySet<string> | undefined): boolean {
  return favorites !== undefined && family.variants.some((variant) => favorites.has(variant.id))
}

/** Stars or unstars the whole family (an edit of the stored favorites, not a copy of them). */
function familyFavoritesPatch(family: ModelFamily, favorite: boolean): ModelPrefsPatch {
  const ids = family.variants.map((variant) => variant.id)
  return favorite ? { star: ids } : { unstar: ids }
}

const savingPrefs = new Map<string, Promise<void>>()

/**
 * Writes model prefs and shows the result at once (the pushed change follows). Saves of one
 * instance run one after another, so an older reply never replaces a newer one on screen. A save
 * belongs to the profile binding it was made in (or the one given): once the window switches
 * profile, a save still waiting is skipped rather than sent to the new profile, and a late reply
 * is not shown.
 */
export function saveModelPrefs(
  instanceId: string,
  patch: ModelPrefsPatch,
  binding: ProfileBinding = currentProfileBinding(),
  /** Another computer whose entry this is (Settings → Providers of it); none for this computer's. */
  node?: string
): Promise<void> {
  const key = `${binding.profileId}\0${binding.epoch}\0${node ?? ''}\0${instanceId}`
  const previous = savingPrefs.get(key) ?? Promise.resolve()
  const saving = previous
    .catch(() => undefined)
    .then(async () => {
      if (!isCurrentProfileBinding(binding)) return
      applySnapshot(await providersApi(node).instances.setModelPrefs(instanceId, patch), binding, node)
    })
  savingPrefs.set(key, saving)
  const settled = () => {
    if (savingPrefs.get(key) === saving) savingPrefs.delete(key)
  }
  saving.then(settled, settled)
  return saving
}

export interface ModelFavorites {
  isFavorite: (instanceId: string | undefined, family: ModelFamily) => boolean
  toggle: (instanceId: string | undefined, family: ModelFamily) => void
  canToggle: (instanceId: string | undefined) => boolean
  /** Models hidden from pickers, per instance. */
  hiddenOf: (instanceId: string | undefined) => ReadonlySet<string> | undefined
}

export function useModelFavorites(): ModelFavorites {
  const { snapshots } = useProviderSnapshots(DEVICE_SCOPE)
  const prefs = useMemo(() => modelPrefsByInstance(snapshots), [snapshots])

  const isFavorite = useCallback(
    (instanceId: string | undefined, family: ModelFamily) => isFamilyFavorite(family, instanceId ? prefs.get(instanceId)?.favorites : undefined),
    [prefs]
  )

  const toggle = useCallback(
    (instanceId: string | undefined, family: ModelFamily) => {
      if (!instanceId) return
      const instance = prefs.get(instanceId)
      if (!instance) return
      const patch = familyFavoritesPatch(family, !isFamilyFavorite(family, instance.favorites))
      void saveModelPrefs(instanceId, patch).catch((error) => console.warn('[providers] could not save the favorite', error))
    },
    [prefs]
  )

  const hiddenOf = useCallback((instanceId: string | undefined) => (instanceId ? prefs.get(instanceId)?.hidden : undefined), [prefs])
  const canToggle = useCallback((instanceId: string | undefined) => Boolean(instanceId && prefs.has(instanceId)), [prefs])

  return { isFavorite, toggle, hiddenOf, canToggle }
}
