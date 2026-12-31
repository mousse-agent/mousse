import { useEffect, useMemo, useState } from 'react'
import type { InstanceSnapshot } from '../../shared/harness/status'
import type { ModelPick } from '../../shared/modelSelection'
import { listingKey, type ModelOverride } from '../../shared/providerInstances'
import type { LlmModelOption } from '../../shared/settings'
import { ensureQualified, unqualifyId } from '../../shared/threadRef'
import type { Project } from '../../shared/types'
import { onProviderListingsChanged, pickerProviders, projectScope, type PickerProvider } from './providerSnapshots'

type ModelCatalogue = { id: string; providers: PickerProvider[] }
type OfferedModel = { provider: PickerProvider; model: LlmModelOption }

const NO_PROVIDERS: readonly PickerProvider[] = []

function offerFor(catalogue: ModelCatalogue, source: PickerProvider, modelId: string): OfferedModel | undefined {
  const offers = catalogue.providers.flatMap((provider) => {
    if (provider.llmProvider !== source.llmProvider) return []
    const model = provider.models.find((entry) => entry.id === modelId)
    return model ? [{ provider, model }] : []
  })
  return offers.find((offer) => listingKey(offer.provider) === listingKey(source)) ??
    (offers.length === 1 ? offers[0] : undefined)
}

function commonProjectModels(catalogues: readonly ModelCatalogue[]) {
  const choices = new Map<string, Map<string, OfferedModel>>()
  const providers = (catalogues[0]?.providers ?? NO_PROVIDERS).flatMap((source) => {
    const models = source.models.flatMap((model) => {
      const offers = new Map<string, OfferedModel>()
      const peers: LlmModelOption[] = []
      for (const catalogue of catalogues) {
        const offer = offerFor(catalogue, source, model.id)
        if (!offer) return []
        peers.push(offer.model)
        offers.set(catalogue.id, offer)
      }
      choices.set(JSON.stringify([listingKey(source), model.id]), offers)
      if (peers.length === 1) return [model]
      const efforts = model.efforts?.filter((effort) => peers.every((peer) => peer.efforts?.includes(effort)))
      return [{
        ...model,
        efforts,
        defaultEffort: model.defaultEffort && (model.defaultEffort === 'off' || efforts?.includes(model.defaultEffort)) ? model.defaultEffort : undefined,
        thinkingOff: peers.some((peer) => peer.thinkingOff === false) ? false as const : undefined
      }]
    })
    return models.length ? [{ ...source, models }] : []
  })

  const selectionFor = (targetId: string, pick: ModelPick, instanceId?: string): ModelOverride => {
    if (!instanceId) throw new Error('Choose a provider entry for this model.')
    const offer = choices.get(JSON.stringify([instanceId, pick.model]))?.get(targetId)
    if (!offer) throw new Error('This model is no longer available for the selected checkout.')
    return { ...pick, llmProvider: offer.provider.llmProvider, instanceId: offer.provider.instanceId }
  }
  return { providers, selectionFor }
}

export function useProjectModelOptions(projects: readonly Pick<Project, 'id' | 'node'>[]) {
  const [open, setOpen] = useState(false)
  const scopeKey = open && projects.length ? JSON.stringify(projects.map(({ id, node }) => ({ id, node }))) : ''
  const [loaded, setLoaded] = useState<{ scopeKey: string; catalogues: ModelCatalogue[]; error: boolean }>()
  useEffect(() => {
    if (!scopeKey) {
      setLoaded(undefined)
      return
    }
    const targets = JSON.parse(scopeKey) as Array<Pick<Project, 'id' | 'node'>>
    let request = 0
    const refresh = () => {
      const current = ++request
      void Promise.allSettled(targets.map(async ({ id, node }) => {
        // Another computer's project keeps its qualified id: the routed call refuses a bare id next to `node`.
        const snapshots = node
          ? await window.mousse.providers.remote<InstanceSnapshot[]>(node, 'providers.snapshots', { scope: projectScope(ensureQualified(node, id)) })
          : await window.mousse.providers.snapshots(projectScope(unqualifyId(id)))
        return { id, providers: pickerProviders(snapshots, []) }
      })).then((results) => {
        if (request !== current) return
        const error = results.some((result) => result.status === 'rejected')
        const catalogues = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
        setLoaded({ scopeKey, catalogues: error ? [] : catalogues, error })
      })
    }
    if (!targets.length) return
    refresh()
    const stop = typeof window.mousse?.providers?.onSnapshots === 'function' ? onProviderListingsChanged(refresh) : undefined
    window.addEventListener('focus', refresh)
    return () => {
      request++
      stop?.()
      window.removeEventListener('focus', refresh)
    }
  }, [scopeKey])

  const current = loaded?.scopeKey === scopeKey ? loaded : undefined
  const common = useMemo(() => commonProjectModels(current?.catalogues ?? []), [current?.catalogues])
  return { ...common, setOpen, loading: !current, error: current?.error }
}
