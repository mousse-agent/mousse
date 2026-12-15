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

export async function bounded<T>(reply: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error()), 10000)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
