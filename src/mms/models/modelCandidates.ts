import { botModelTier, type BotModelTier } from '../../shared/bots/personal/modelTiers'
import type { InstanceSnapshot } from '../../shared/harness/status'
import type { InstanceModel } from '../../shared/harness/types'
import type { ModelCatalog } from '../../shared/modelCatalog'
import { isLocalInstanceId } from '../../shared/localServers'
import { lowestReasoningLevel } from '../../shared/modelVariants'

/**
 * What every hidden model choice reads from a provider snapshot: bots' model (`bots/model/candidates.ts`) and Automatic
 * thread naming (`orchestrator/TitleModelIndex.ts`). From what is known now; nothing here asks a provider.
 */

export type ModelCredential = 'subscription' | 'api_key' | 'ambient' | 'unknown'

/** Whether an instance is ready to run a turn now: enabled, signed in (or needing none) and running. */
export function instanceReady(snapshot: InstanceSnapshot): boolean {
  return snapshot.enabled.effective && (snapshot.auth.state === 'signed_in' || snapshot.auth.state === 'not_required') && snapshot.runs.state === 'yes'
}

/** How the instance pays for its requests: a subscription, an API key, the environment's, or unknown. */
export function credentialOf(snapshot: InstanceSnapshot): ModelCredential {
  // Codex runs only on a ChatGPT sign-in (never an API key) and sets no credential of its own.
  if (snapshot.driver === 'codex') return 'subscription'
  return snapshot.auth.credential ?? 'unknown'
}

/**
 * Whether a model's requests on an entry are never billed by use, as far as Mousse can tell: on a plan's sign-in
 * (Antigravity's is always a Google account's plan) or a model server of the owner's. One that can't tell is not.
 */
export function runsUnbilled(snapshot: InstanceSnapshot, model: Pick<InstanceModel, 'local'> | undefined): boolean {
  // Local entries hold hosted APIs and Ollama's cloud models too.
  if (isLocalInstanceId(snapshot.instanceId)) return Boolean(model?.local && !model.local.hosted && !model.local.cloud && !model.local.keyed)
  if (snapshot.driver === 'antigravity') return true
  // A gateway's token reads as a plan's sign-in; what the prompt cache rests on tells them apart.
  if (snapshot.driver === 'claude' && snapshot.promptCacheHour?.basis !== 'subscription') return false
  if (snapshot.auth.billedByUse) return false
  // Read before `credentialOf`: a Codex entry on a model route of its own runs on that route's key.
  if (snapshot.auth.credential && snapshot.auth.credential !== 'subscription') return false
  return credentialOf(snapshot) === 'subscription'
}

/** The signed-in account's id (a salted hash), when the entry can tell it. */
export function accountOf(snapshot: InstanceSnapshot): string | undefined {
  const id = snapshot.auth.account?.id
  return id && id !== 'unknown' ? id : undefined
}

/**
 * A model's tier on an entry. Codex's `default` is the model Codex picks for the account: a standard one. Claude Code's
 * `default` stands for Opus or Sonnet by plan, so it stays `unknown` and its `sonnet` and `opus` entries are ranked
 * instead. `resolvedId` is the model an alias runs (`haiku` → `claude-haiku-5-5`), read before the alias itself.
 */
export function candidateTier(driver: string, model: string, catalog: ModelCatalog | undefined, resolvedId?: string): BotModelTier {
  if (driver === 'codex' && model === 'default') return 'standard'
  if (resolvedId && resolvedId !== model) {
    const resolved = botModelTier(resolvedId, catalog)
    if (resolved !== 'unknown') return resolved
  }
  return botModelTier(model, catalog)
}

/**
 * The level a naming request asks for: Pi turns thinking off when it can, and every model that
 * lists reasoning levels runs at its lowest supported level.
 */
export function titleEffortFor(driver: string, model: InstanceModel): string | undefined {
  const efforts = model.capabilities.efforts
  if (driver === 'pi' && model.capabilities.thinkingOff !== false) return undefined
  return lowestReasoningLevel(efforts)
}
