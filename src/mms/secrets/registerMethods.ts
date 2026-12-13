import { SecretBindingUnavailableError } from './SecretBindings'
import { pastedSecretShape, pastedSecretValue } from '../../shared/secretShapes'
import { SECRET_KEEPS, secretValueProblem, type SecretKeep } from '../../shared/secretRequests'
import type { SecretVault } from './SecretVault'
import { isKeyName } from '../../shared/automationKeys'
import type { SecretEntryView, SecretRequestView } from '../../shared/secretRequests'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import { SecretRequestError } from './SecretRequests'
import type { SecretShareView } from '../../shared/secform'

export const SECRETS_CAPABILITY = 'secrets.v1'

/** What the secret methods need from the profile. */
export interface SecretsDomain {
  requests: {
    list(threadId: string): SecretRequestView[]
    answer(threadId: string, requestId: string, value: unknown, keep: unknown): { name: string }
    useSaved(threadId: string, requestId: string): { name: string }
    decline(threadId: string, requestId: string): void
  }
  pasted?: { vault: SecretVault; homeFor(botId: string): { threadId: string; allowed: boolean } }
  /** `/secform`: the secrets a person shares in a thread or a bot's chat. */
  shares?: {
    share(input: { threadId: string; fields: unknown; expiry: unknown; singleUse: unknown; audience: unknown }): SecretShareView
    list(threadId: string): SecretShareView[]
    revoke(threadId: string, shareId: string): SecretShareView
  }
  list(): SecretEntryView[]
  delete(name: string): boolean
}

const id = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value || value.length > 256) throw new DomainRpcError('invalid_params', `${what} is required`)
  return value
}

/** Only a person at a window of this computer answers a card or removes a secret; no agent, CLI or other computer. */
function fromWindow(context: HandlerContext): void {
  if (context.connection?.clientType !== 'gui') throw new DomainRpcError('forbidden', 'Answer it in a Mousse window on the computer that runs the thread.')
}

/**
 * `/secform` and a secret card are filled in by a person at a Mousse window: on this computer, or on another of the
 * user's computers for a thread this one runs (a routed call, sent over the encrypted link between them). Never an
 * agent or a CLI.
 */
function fromPerson(context: HandlerContext): void {
  const connection = context.connection
  if (connection?.clientType === 'gui' || (connection?.clientType === 'bridge' && connection.bridgeCaller)) return
  throw new DomainRpcError('forbidden', 'Answer it in a Mousse window.')
}

/** A refusal in words that never repeat what was typed. */
function refusal(error: unknown): never {
  if (error instanceof DomainRpcError) throw error
  if (error instanceof SecretRequestError) throw new DomainRpcError(error.code === 'invalid' ? 'invalid_params' : 'not_found', error.message)
  if (error instanceof SecretBindingUnavailableError) throw new DomainRpcError('secret_store_failed', error.message)
  // Anything else (a disk error while saving) is reported by kind only.
  throw new DomainRpcError('secret_store_failed', 'The secret could not be saved. Nothing was stored.')
}

/**
 * Secret requests (#595): `secrets.requests.*` lists a thread's open cards and answers them; `secrets.list` and
 * `secrets.delete` are Settings → Secrets. No reply, event or error holds a value.
 */
export function registerSecretMethods(domains: DomainHandlerRegistry, domainFor: (profileId: string) => Promise<SecretsDomain>): void {
  const bound = async (binding: { profileId: string } | undefined) => {
    if (!binding) throw new DomainRpcError('profile_required', 'Secrets need a profile')
    return domainFor(binding.profileId)
  }
  domains.register({
    method: 'secrets.keepPasted', scope: 'profile', capability: SECRETS_CAPABILITY,
    validate: params => {
      // Unknown fields are refused without repeating field names: even a malformed request may hold a key there.
      if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !['profileId', 'botId', 'value', 'keep'].includes(key))) throw new DomainRpcError('invalid_params', 'Enter a key and choose how long to keep it.')
      const p = params as Record<string, unknown>
      id(p.botId, 'A bot id')
      const problem = secretValueProblem(p.value)
      if (problem) throw new DomainRpcError('invalid_params', problem)
      const shape = pastedSecretShape(p.value as string)
      if (!shape || shape.start !== 0 || shape.end !== (p.value as string).length) throw new DomainRpcError('invalid_params', 'This does not look like a key.')
      if (!(SECRET_KEEPS as readonly unknown[]).includes(p.keep)) throw new DomainRpcError('invalid_params', 'Choose how long to keep it.')
      return p
    },
    async handle(context, params, binding) {
      fromWindow(context)
      try {
        const domain = (await bound(binding)).pasted
        if (!domain) throw new DomainRpcError('not_found', 'This bot cannot keep secrets here.')
        const home = domain.homeFor(params.botId as string)
        if (!home.allowed) throw new DomainRpcError('forbidden', "This bot is not set up yet, so it can't keep a key.")
        const name = domain.vault.freeName(pastedSecretShape(params.value as string)!.name)
        domain.vault.store(name, pastedSecretValue(params.value as string), { keep: params.keep as SecretKeep, threadId: home.threadId })
        return { name }
      } catch (error) { refusal(error) }
    }
  })
  domains.register({
    method: 'secrets.requests.list',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId'])
      id(p.threadId, 'A thread id')
      return p
    },
    async handle(_context, params, binding) {
      return { requests: (await bound(binding)).requests.list(params.threadId as string) }
    }
  })
  domains.register({
    method: 'secrets.requests.answer',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId', 'requestId', 'value', 'keep'])
      id(p.threadId, 'A thread id')
      id(p.requestId, 'A request id')
      // The value's own checks run in the service, in words that never repeat it.
      if (typeof p.value !== 'string') throw new DomainRpcError('invalid_params', 'Enter the secret.')
      return p
    },
    async handle(context, params, binding) {
      fromPerson(context)
      const domain = await bound(binding)
      try {
        return domain.requests.answer(params.threadId as string, params.requestId as string, params.value, params.keep)
      } catch (error) {
        refusal(error)
      }
    }
  })
  domains.register({
    method: 'secrets.requests.useSaved',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId', 'requestId'])
      id(p.threadId, 'A thread id')
      id(p.requestId, 'A request id')
      return p
    },
    async handle(context, params, binding) {
      fromPerson(context)
      const domain = await bound(binding)
      try {
        return domain.requests.useSaved(params.threadId as string, params.requestId as string)
      } catch (error) {
        refusal(error)
      }
    }
  })
  domains.register({
    method: 'secrets.requests.decline',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId', 'requestId'])
      id(p.threadId, 'A thread id')
      id(p.requestId, 'A request id')
      return p
    },
    async handle(context, params, binding) {
      fromPerson(context)
      const domain = await bound(binding)
      try {
        domain.requests.decline(params.threadId as string, params.requestId as string)
        return { ok: true }
      } catch (error) {
        refusal(error)
      }
    }
  })
  domains.register({
    method: 'secrets.share',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      // Unknown fields are refused without naming them: even a malformed form may hold a value there.
      if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some((key) => !['profileId', 'threadId', 'fields', 'values', 'expiry', 'singleUse', 'audience'].includes(key))) {
        throw new DomainRpcError('invalid_params', 'Fill in the form again.')
      }
      const p = params as Record<string, unknown>
      id(p.threadId, 'A thread id')
      if (!Array.isArray(p.fields) || !Array.isArray(p.values) || p.fields.length !== p.values.length) throw new DomainRpcError('invalid_params', 'Fill in the form again.')
      return p
    },
    async handle(context, params, binding) {
      fromPerson(context)
      const domain = await bound(binding)
      if (!domain.shares) throw new DomainRpcError('not_found', 'Secrets cannot be shared here.')
      // The values travel apart from the names (`values`), so a routed call's ledger never matches a retry on them.
      const fields = (params.fields as unknown[]).map((field, index) => ({ ...(field && typeof field === 'object' ? field : {}), value: (params.values as unknown[])[index] }))
      try {
        return { share: domain.shares.share({ threadId: params.threadId as string, fields, expiry: params.expiry, singleUse: params.singleUse, audience: params.audience }) }
      } catch (error) {
        refusal(error)
      }
    }
  })
  domains.register({
    method: 'secrets.shares.list',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId'])
      id(p.threadId, 'A thread id')
      return p
    },
    async handle(_context, params, binding) {
      return { shares: (await bound(binding)).shares?.list(params.threadId as string) ?? [] }
    }
  })
  domains.register({
    method: 'secrets.shares.revoke',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'threadId', 'shareId'])
      id(p.threadId, 'A thread id')
      id(p.shareId, 'A share id')
      return p
    },
    async handle(context, params, binding) {
      fromPerson(context)
      const domain = await bound(binding)
      if (!domain.shares) throw new DomainRpcError('not_found', 'These secrets are no longer listed.')
      try {
        return { share: domain.shares.revoke(params.threadId as string, params.shareId as string) }
      } catch (error) {
        refusal(error)
      }
    }
  })
  domains.register({
    method: 'secrets.list',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => domainObject(params ?? {}, ['profileId']),
    async handle(_context, _params, binding) {
      return { secrets: (await bound(binding)).list() }
    }
  })
  domains.register({
    method: 'secrets.delete',
    scope: 'profile',
    capability: SECRETS_CAPABILITY,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'name'])
      if (!isKeyName(p.name)) throw new DomainRpcError('invalid_params', 'A secret name is a word like GITHUB_TOKEN')
      return p
    },
    async handle(context, params, binding) {
      fromWindow(context)
      return { deleted: (await bound(binding)).delete(params.name as string) }
    }
  })
}
