import type { CodexModelRoute, ModelRouteView } from '../../../../shared/harness/modelRoute'
import type { UsageProxyKeyStore } from '../../../providers/usageProxyKeys'
import type { AuthReading, DriverRuntime, RuntimeUsage } from '../../driver'
import type { UseLimitResetResponse } from '../../../../shared/providerAuth'
import { checkProxyKey, localProxyOrigin, readLocalProxyCodexUsage, useLocalProxyCodexReset, type ProxyUsage, type ProxyUsageOptions } from '../claude/localProxyUsage'
import type { CodexProviderService } from './CodexProviderService'
import { maskKey, readCodexConfig, routeOffer, routeTable } from './providerRoute'

/**
 * What every Codex runtime on a model route shows (docs/plans/codex-own-provider.md): the editor's
 * view of the route, its sign-in reading and its usage. The entry on the user's own Codex and the
 * managed entry both use these, so a route reads the same whichever Codex runs it.
 */

/** An entry that runs on a route says what it bills wherever the ChatGPT sign-in was named. */
export const ROUTE_METHOD_LABEL = 'API key'

/** A route billed by an API key has no plan, so no limits or resets. */
export const ROUTE_USAGE: RuntimeUsage = { status: 'unavailable', windows: [], message: 'This entry bills an API key, which has no plan limits here.' }

/** The proxy management keys saved in Mousse, one per proxy origin: the same store Claude's usage reads. */
export type UsageProxyKeys = Pick<UsageProxyKeyStore, 'get' | 'set' | 'clear'>

/**
 * The usage of an entry on a route. A route to a CLIProxyAPI on this computer or the private
 * network runs on that proxy's ChatGPT sign-ins, so their plan limits are read through it, as
 * Claude's are (`readLocalProxyCodexUsage`), with the key saved for that proxy. Any other route
 * bills an API key and has none.
 */
export async function routeUsage(baseUrl: string | undefined, keys: UsageProxyKeys | undefined, signal?: AbortSignal, read: (options: ProxyUsageOptions) => Promise<ProxyUsage | undefined> = readLocalProxyCodexUsage): Promise<RuntimeUsage> {
  const origin = localProxyOrigin(baseUrl)
  if (!origin) return ROUTE_USAGE
  const key = keys?.get(origin)
  const proxy = await read({ baseUrl, managementKey: key, ...(key ? { keySource: 'saved' as const } : {}), ...(signal ? { signal } : {}) }).catch(() => undefined)
  return proxy ?? ROUTE_USAGE
}

/**
 * Uses one of the plan's banked resets on a route to a CLIProxyAPI on this computer or the private
 * network, through that proxy's ChatGPT sign-in and the key saved for it (`useLocalProxyCodexReset`).
 * A route that bills an API key has no resets, and one without a saved key cannot reach them.
 */
export async function routeLimitReset(baseUrl: string | undefined, keys: UsageProxyKeys | undefined, creditId: string | undefined, signal?: AbortSignal, use: typeof useLocalProxyCodexReset = useLocalProxyCodexReset): Promise<UseLimitResetResponse> {
  const origin = localProxyOrigin(baseUrl)
  if (!origin) throw new Error('This entry bills an API key, which has no plan resets.')
  const key = keys?.get(origin)
  if (!key) throw new Error('Enter the proxy key first')
  return use({ baseUrl, managementKey: key, keySource: 'saved', ...(signal ? { signal } : {}) }, creditId)
}

/**
 * Saves the management key of the proxy the route points at, after one management call shows the
 * proxy accepts it (`checkProxyKey`), for that origin only; or forgets it. The key is never returned.
 */
export function routeProxyKey(baseUrl: () => string | undefined, keys: () => UsageProxyKeys | undefined, check: typeof checkProxyKey = checkProxyKey): NonNullable<DriverRuntime['usageProxyKey']> {
  return {
    set: async (key, signal) => {
      const url = baseUrl()
      const origin = localProxyOrigin(url)
      const store = keys()
      if (!origin || !store) return { ok: false, reason: 'no_proxy' }
      const result = await check({ baseUrl: url, key, ...(signal ? { signal } : {}) })
      if (result.ok) store.set(origin, key.trim())
      return result
    },
    clear: () => {
      const origin = localProxyOrigin(baseUrl())
      if (origin) keys()?.clear(origin)
    }
  }
}

/**
 * The route view the provider editor reads: the stored route with what config.toml holds for it now,
 * and the provider the file selects when it is not the one agreed to (offered to agree to). The key
 * is only ever masked.
 */
export function codexModelRouteView(route: CodexModelRoute | undefined, home: string): ModelRouteView {
  const reading = readCodexConfig(home)
  const found = routeOffer(reading)
  const offer = found.kind === 'offer' && (found.table !== route?.table || found.baseUrl !== route?.baseUrl)
    ? { offer: { table: found.table, name: found.name, baseUrl: found.baseUrl, host: found.host, keyMasked: found.keyMasked } }
    : {}
  if (!route) return { kind: 'chatgpt', ...offer, ...(found.kind === 'problem' ? { problem: found.message } : {}) }
  const read = routeTable(route, reading)
  if (!read.ok) {
    let host = route.baseUrl
    try {
      host = new URL(route.baseUrl).host
    } catch {
      // Shown as stored.
    }
    return { kind: 'custom', table: route.table, host, problem: read.message, ...offer }
  }
  return { kind: 'custom', table: route.table, name: read.table.name, host: read.table.host, keyMasked: maskKey(read.table.key), ...offer }
}

/**
 * An entry on its model route: ready when the key in config.toml was accepted, with what it bills.
 * Signing in with ChatGPT changes nothing here, so no sign-in is offered; a problem says what to fix.
 */
export function routeAuthReading(service: CodexProviderService, status: Awaited<ReturnType<CodexProviderService['status']>>): AuthReading {
  const methodLabel = ROUTE_METHOD_LABEL
  if (status.state === 'connected') {
    const account = service.account()
    return { state: 'signed_in', methodLabel, credential: 'api_key', ...(account?.label ? { account: { label: account.label } } : {}), ...(account?.subject ? { subject: account.subject } : {}) }
  }
  return { state: 'unknown', methodLabel, ...(status.message ? { message: status.message } : {}) }
}
