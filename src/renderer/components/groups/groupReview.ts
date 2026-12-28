// Only normalize bracketed IPv6. Preserve explicit ports, including :443,
// and reject alternate numeric host spellings that the URL parser rewrites.
export function displayServerHost(host: string) {
  if (typeof host !== 'string' || host.length > 259) return
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:[1-9]\d{0,4})?$/i.exec(host)
  if (!match) return
  try {
    const { hostname } = new URL('https://' + host)
    if (host.startsWith('[')) return hostname + (match[2] ?? '')
    return hostname === match[1].toLowerCase() ? host : undefined
  } catch {
    return
  }
}

/** A comparison code, grouped in fours so that it is the same to the eye on both devices. */
export const grouped = (code: string) => code.toUpperCase().match(/.{1,4}/g)?.join(' ') ?? code

/** The system asks the person to confirm, who may first compare the fingerprint with somebody. */
export const CONFIRM_MS = 5 * 60_000

/** The answer was lost, or its review ran out. The server is asked about again, and is known by then if it was added. */
export const TRUST_UNKNOWN = 'Could not tell whether this server was added. Go on to check it again.'

/** Why a private server was not added. Undefined for a reason that is not about trusting it. */
export function trustRefused(code?: string): string | undefined {
  if (code === 'not_confirmed') return 'This was not confirmed, so the server was not added.'
  if (code === 'changed')
    // Another key at an address it trusts, or a key it trusts at another address: the client does not say which.
    return 'This doesn’t match a server you already trust: its address or its identity is different. Mousse won’t connect. Ask the person who runs it.'
  if (code === 'trust_failed') return 'This server is not the one the link names. It was not added.'
  if (code === 'blocked_address') return 'Mousse can’t connect to this address.'
  if (code === 'expired') return 'That took too long, so the server was not added. Go on to check it again.'
  if (code === 'unavailable') return 'Could not reach this server. Check your connection and try again.'
}

export async function bounded<T>(reply: Promise<T>, ms = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error()), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
