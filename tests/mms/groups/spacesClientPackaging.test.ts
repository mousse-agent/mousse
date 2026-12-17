/**
 * Every packaged app and CLI copies the chat Group client to `resources/spaces-client`, where
 * `src/mms/groups/pipe.ts` looks for it, and every script that packages one builds it first.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '..', '..', '..')
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
const cli = load(readFileSync(resolve(ROOT, 'electron-builder.cli.yml'), 'utf8')) as Record<string, any>
const entry = { from: 'native/spaces-client/target/package', to: 'spaces-client' }

describe('spaces client packaging', () => {
  it('ships in the desktop app on every platform', () => {
    expect(pkg.build.extraResources).toContainEqual(entry)
  })

  it.each(['win', 'linux'])('ships in the %s CLI', (platform) => {
    const resources = [...(cli.extraResources ?? []), ...(cli[platform]?.extraResources ?? [])]
    expect(resources).toContainEqual(entry)
  })

  it.each(['dist', 'dist:win:cli:prep', 'dist:linux:package', 'dist:mac:prep'])('%s builds it', (script) => {
    expect(pkg.scripts[script]).toContain('node scripts/build-spaces-client.mjs --require')
  })
})
