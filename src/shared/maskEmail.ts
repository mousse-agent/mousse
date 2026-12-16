const DOTS = '•••'

/**
 * An email masked for showing: the first two characters of the local part, the first of the domain and its last
 * label kept, the rest dots. `alice@gmail.com` → `al•••@g•••.com`; `bob@x.co.uk` → `b•••@x•••.uk` (a short local part keeps less). Text that is not
 * an email is masked whole (`•••`), so nothing unmasked ever comes out. Characters count as code points, so a
 * non-ASCII address is never cut inside one.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at <= 0 || at === email.length - 1) return DOTS
  const local = Array.from(email.slice(0, at))
  const domain = email.slice(at + 1)
  const labels = domain.split('.')
  const tld = labels.length > 1 ? labels[labels.length - 1] : ''
  const keepLocal = local.length > 3 ? 2 : local.length > 1 ? 1 : 0
  const head = Array.from(domain)[0] ?? ''
  return `${local.slice(0, keepLocal).join('')}${DOTS}@${head}${DOTS}${tld ? `.${tld}` : ''}`
}
