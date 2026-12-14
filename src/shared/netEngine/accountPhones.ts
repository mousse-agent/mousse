/** What a phone on the Plus account runs on, as people say it: `android` → Android, `ios` → iPhone. */
export function phonePlatformLabel(platform: string): string | undefined {
  const text = platform.trim().toLowerCase()
  if (!text) return undefined
  if (text === 'ios' || text === 'iphone') return 'iPhone'
  if (text === 'ipados' || text === 'ipad') return 'iPad'
  if (text === 'android') return 'Android'
  return platform.trim().charAt(0).toUpperCase() + platform.trim().slice(1)
}
