export const GOOGLE_ACCOUNTS = 'https://accounts.google.com'

export function isGoogleSignIn(url: string): boolean {
  const page = URL.parse(url)
  return page?.origin === GOOGLE_ACCOUNTS && /^\/(?:v\d+\/signin|signin|ServiceLogin|AccountChooser|o\/oauth2)(?:\/|$)/i.test(page.pathname)
}

// Restart the flow in one browser. Replaying the Google URL would leave state, cookies and the
// popup's opener behind in Electron. Never forward a path, query, credentials or redirect parameter.
export function restartSite(url: string): string | undefined {
  const page = URL.parse(url)
  return page?.protocol === 'https:' && page.origin !== GOOGLE_ACCOUNTS ? page.origin : undefined
}
