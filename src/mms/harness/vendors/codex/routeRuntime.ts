import type { CodexModelRoute, ModelRouteView } from '../../../../shared/harness/modelRoute'
import type { AuthReading, RuntimeUsage } from '../../driver'
import type { CodexProviderService } from './CodexProviderService'
import { maskKey, readCodexConfig, routeOffer, routeTable } from './providerRoute'

/**
 * What every Codex runtime on a model route shows (docs/plans/codex-own-provider.md): the editor's
 * view of the route, its sign-in reading and its usage. The entry on the user's own Codex and the
 * managed entry both use these, so a route reads the same whichever Codex runs it.
 */

/** An entry that runs on a route says what it bills wherever the ChatGPT sign-in was named. */
export const ROUTE_METHOD_LABEL = 'API key'

/** A route has no plan, so no limits or resets. */
export const ROUTE_USAGE: RuntimeUsage = { status: 'unavailable', windows: [], message: 'This entry bills an API key, which has no plan limits here.' }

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
