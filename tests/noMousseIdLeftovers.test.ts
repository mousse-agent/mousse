/**
 * The old hosted account service (Net v1) was removed; the new networking's account replaced it. The guard: no tracked
 * source, test or doc uses the old service's code names again, outside the files listed below. The words "Mousse ID"
 * are allowed: they are the new account's name.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const ROOT = join(__dirname, '..')

/** The old service's exact code names. */
export const LEFTOVER = [/mousseId/, /MOUSSE_ID/, /\/v1\/app\/session/]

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

it('no tracked file uses the old service code names outside the allowed ones', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
  expect(leftovers(files, (file) => readFileSync(join(ROOT, file), 'utf8'))).toEqual([])
})

it('catches a new code name in any text file, and leaves the account name, marked history and binaries alone', () => {
  const texts: Record<string, string> = {
    'src/a.ts': '// Sign in with Mousse ID',
    'src/b.ts': 'const mousseId = 1',
    'src/c.ts': '// Mousse identified the sender',
    'docs/plans/old.md': `${HISTORICAL} It is history.\n\nMOUSSE_ID_ORIGIN did this.`,
    'docs/net/new.md': 'Set MOUSSE_ID_ORIGIN.',
    'docs/plans/current.md': `${PARTLY_HISTORICAL}; the rest of this document is current.\n\nMOUSSE_ID_ORIGIN did this.`,
    'native/input-helper/src/main.rs': '// reads /v1/app/session',
    'scripts/xdev-e2e/Dockerfile': 'ENV MOUSSE_ID_ORIGIN=x',
    'src/tool.mts': 'const mousseId = 1',
    'assets/icon.png': '\0PNG Mousse ID'
  }
  expect(leftovers(Object.keys(texts), (file) => texts[file])).toEqual([
    'src/b.ts',
    'docs/net/new.md',
    'native/input-helper/src/main.rs',
    'scripts/xdev-e2e/Dockerfile',
    'src/tool.mts'
  ])
})
