/**
 * Mousse ID, the old hosted account service, was removed; Mousse Plus replaced it. The guard: no tracked source, test or
 * doc names it again, outside the files listed below.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const ROOT = join(__dirname, '..')

/** "Mousse ID" in any case (not "Mousse identified"), and the exact code names. */
export const LEFTOVER = [/\bmousse id\b/i, /mousseId/, /MOUSSE_ID/, /\/v1\/app\/session/]

/** Files that may still name it, each with its reason. */
const ALLOWED: Record<string, string> = {
  'src/mms/netEngine/probes.ts': 'reads MOUSSE_ID_ORIGIN, the name the mousse-net check kit uses',
  'tests/netEngine/checks/harness.ts': 'sets MOUSSE_ID_ORIGIN for the mousse-net check kit',
  'tests/netEngine/routesRunEgress.test.ts': 'sets MOUSSE_ID_ORIGIN for the routes check',
  'CHANGELOG.md': 'past entries stay as written',
  'tests/noMousseIdLeftovers.test.ts': 'this guard'
}

/**
 * A note under docs/ may name it when its first lines mark it as history: the whole note, or (in a note that is
 * otherwise current) only its passages about Mousse ID.
 */
const HISTORICAL = '> Historical: Mousse ID was removed.'
const PARTLY_HISTORICAL = '> Note: Mousse ID was removed; Mousse Plus replaces it. Passages about Mousse ID below are historical'

/** Binary files (a NUL byte in their first 8 KB) are skipped; every other tracked file is read as text. */
const binary = (text: string): boolean => text.slice(0, 8192).includes('\0')

export function leftovers(files: string[], read: (file: string) => string): string[] {
  return files.filter((file) => {
    if (file in ALLOWED) return false
    const text = read(file)
    if (binary(text) || !LEFTOVER.some((pattern) => pattern.test(text))) return false
    const marked = text.split('\n', 12).some((line) => line.startsWith(HISTORICAL) || line.startsWith(PARTLY_HISTORICAL))
    return !(file.startsWith('docs/') && marked)
  })
}

it('no tracked file names Mousse ID outside the allowed ones', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
  expect(leftovers(files, (file) => readFileSync(join(ROOT, file), 'utf8'))).toEqual([])
})

it('catches a new mention in any text file, and leaves ordinary words, marked history and binaries alone', () => {
  const texts: Record<string, string> = {
    'src/a.ts': '// Sign in with Mousse ID',
    'src/b.ts': 'const mousseId = 1',
    'src/c.ts': '// Mousse identified the sender',
    'docs/plans/old.md': `${HISTORICAL} It is history.\n\nMousse ID did this.`,
    'docs/net/new.md': 'Mousse ID does this.',
    'docs/plans/current.md': `${PARTLY_HISTORICAL}; the rest of this document is current.\n\nMousse ID did this.`,
    'native/input-helper/src/main.rs': '// Sign in with Mousse ID',
    'scripts/xdev-e2e/Dockerfile': 'ENV MOUSSE_ID_ORIGIN=x',
    'src/tool.mts': 'const mousseId = 1',
    'assets/icon.png': '\0PNG Mousse ID'
  }
  expect(leftovers(Object.keys(texts), (file) => texts[file])).toEqual([
    'src/a.ts',
    'src/b.ts',
    'docs/net/new.md',
    'native/input-helper/src/main.rs',
    'scripts/xdev-e2e/Dockerfile',
    'src/tool.mts'
  ])
})
