/** A device's Mousse version and platform, as it says them in `hello`. An older app says neither. */
export interface HelloAbout {
  version: string
  platform?: string
  arch?: string
}

const ABOUT_TEXT = /^[0-9A-Za-z._+-]{1,64}$/

/** Reads what a `hello` says of the app that sent it; anything off is dropped, never trusted. */
export function helloAbout(header: Record<string, unknown>): HelloAbout | undefined {
  if (typeof header.version !== 'string' || !ABOUT_TEXT.test(header.version)) return undefined
  const text = (value: unknown) => (typeof value === 'string' && ABOUT_TEXT.test(value) ? value : undefined)
  const platform = text(header.platform)
  const arch = text(header.arch)
  return { version: header.version, ...(platform ? { platform } : {}), ...(arch ? { arch } : {}) }
}
