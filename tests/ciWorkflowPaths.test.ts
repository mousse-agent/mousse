/**
 * The CI workflows name scripts and test files by path: each must still exist, or the job fails on a file a change
 * removed. Nothing in them reads browser binaries a script downloaded into `.mousse-dev` (the app's browser is Electron's).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const workflows = readdirSync(join(root, '.github/workflows')).filter((name) => /\.ya?ml$/.test(name))

describe('the CI workflows', () => {
  it.each(workflows)('%s names only scripts and tests that exist', (name) => {
    const text = readFileSync(join(root, '.github/workflows', name), 'utf8')
    // The extension ends the name: `fixtures/direct-address.json` is not a `.js` file.
    const named = [...text.matchAll(/(?:^|[\s'"=])((?:scripts|tests)\/[\w./-]+\.(?:mjs|cjs|js|ts|tsx))(?!\w)/gm)].map((match) => match[1]!)
    expect(named.filter((path) => !existsSync(join(root, path)))).toEqual([])
    expect(text).not.toMatch(/browser-binaries/)
  })
})
