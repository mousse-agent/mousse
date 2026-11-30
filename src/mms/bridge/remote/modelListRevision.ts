import { createHash } from 'node:crypto'
import type { HarnessGateway, HarnessGatewayEvent } from '../../harness/gateway'
import type { MousseSettings } from '../../../shared/settings'
import { onSettingsSaved } from '../../settings/SettingsStore'

/**
 * The model-list revision this computer puts in its private lists (stage 8 of #2287): a short digest of what a
 * composer of another computer would read of its models (`composer.options`: the providers each with its models, and
 * the default model). It moves whenever a provider is added, removed, turned on or off, signs in or out, or its models
 * change, so another computer reads its models again only then. Absent while there is no harness to read.
 */
export interface ModelListRevisionPort {
  revision(): string | undefined
  /** Calls `listener` after anything that may move the revision; returns the unsubscribe. */
  onChange(listener: () => void): () => void
}

export interface ModelListRevisionInput {
  harness?: Pick<HarnessGateway, 'listedLlmProviders'> & { instances: { subscribe(listener: (event: HarnessGatewayEvent) => void): () => void } }
  settings: { get(): Pick<MousseSettings, 'provider'> }
  /** A setting was saved here (the default model is a setting). */
  onSettingsSaved?: (listener: () => void) => () => void
}

/** The digest of the model list a composer there reads; undefined without a harness, or when it cannot be read. */
export function modelListDigest(input: Pick<ModelListRevisionInput, 'harness' | 'settings'>): string | undefined {
  if (!input.harness) return undefined
  try {
    const provider = input.settings.get().provider
    const listed = {
      providers: input.harness.listedLlmProviders({ kind: 'device' }),
      defaultModel: provider?.model ? [provider.instanceId ?? null, provider.llmProvider, provider.model, provider.effort ?? null] : null
    }
    return createHash('sha256').update(JSON.stringify(listed)).digest('base64url').slice(0, 16)
  } catch {
    return undefined
  }
}

/**
 * The revision, read again only after the harness says this computer's own providers changed or a setting was saved
 * while someone follows it, since the lists read it on every snapshot. Without a follower each read computes it.
 */
export class ModelListRevision implements ModelListRevisionPort {
  private cached: string | undefined
  private fresh = false
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | undefined

  constructor(private readonly input: ModelListRevisionInput) {}

  revision(): string | undefined {
    if (this.off && this.fresh) return this.cached
    const revision = modelListDigest(this.input)
    if (this.off) {
      this.cached = revision
      this.fresh = true
    }
    return revision
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    if (!this.off) this.follow()
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return
      this.off?.()
      this.off = undefined
      this.fresh = false
      this.cached = undefined
    }
  }

  private follow(): void {
    const changed = (): void => {
      this.fresh = false
      for (const listener of [...this.listeners]) {
        try {
          listener()
        } catch {
          // One follower's failure never keeps the others from hearing.
        }
      }
    }
    const offHarness = this.input.harness?.instances.subscribe((event) => {
      // Only the computer's own list: a project's view of it is not what another computer's composer reads.
      if (event.type === 'snapshots' && event.data.scope.kind === 'device') changed()
    })
    const offSettings = (this.input.onSettingsSaved ?? onSettingsSaved)(changed)
    this.off = () => {
      offHarness?.()
      offSettings()
    }
  }
}
