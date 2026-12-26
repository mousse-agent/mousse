export interface ChangelogSection {
  version: string
  date?: string
  items: string[]
}

export function parseChangelog(text: string): { unreleased: { text: string; line: number }[]; releases: ChangelogSection[] }
export function compareVersions(a: string, b: string): -1 | 0 | 1
export function isPrerelease(version: string): boolean
export function buildChangelog(options: {
  root: string
  version: string
  today?: string
  strict?: boolean
  groups?: boolean
  git?: (args: string[]) => string
}): ChangelogSection[]
