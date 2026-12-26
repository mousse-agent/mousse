/** An operating system by the name people call it. */
export const PLATFORM_WORDS: Readonly<Record<string, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android', ios: 'iOS' }

export const platformWord = (platform: string | undefined): string | undefined => (platform ? (PLATFORM_WORDS[platform] ?? platform) : undefined)

/** The computer whose page it is, by what it is. */
export const computerWord = (platform: string | undefined): string =>
  ({ darwin: 'Mac', win32: 'Windows', linux: 'Linux' })[platform ?? ''] ?? ''

/** `0.3.1-nightly.20261221.370` counts its nightlies across versions, so its last number alone tells two apart. */
const NIGHTLY = /-nightly\.\d+\.(\d+)$/

/**
 * A Mousse version as the page shows it: only the part a person tells two apart by. A nightly is its number ("370");
 * a release is the whole version ("0.3.1").
 */
export const shortVersion = (version: string): string => NIGHTLY.exec(version)?.[1] ?? version

/** Two versions, one behind the other, in the same terms: "368 → 370", or in full when only one of them is a nightly. */
export function versionStep(from: string, to: string): string {
  const both = NIGHTLY.test(from) === NIGHTLY.test(to)
  return both ? `${shortVersion(from)} → ${shortVersion(to)}` : `${from} → ${to}`
}
