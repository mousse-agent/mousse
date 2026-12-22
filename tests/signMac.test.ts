/**
 * Custom macOS signing hook (`scripts/sign-mac.mjs`): signs `mousse-helper` with minimal entitlements while keeping
 * the `mousse-helper` signing identifier so existing Developer ID "Mousse Net" Keychain ACLs remain readable across
 * updates, before `@electron/osx-sign` signs and seals the outer `Mousse.app` bundle.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import signMac, {
  buildHelperCodesignArgs,
  composeIgnore,
  HELPER_ENTITLEMENTS_PATH,
  HELPER_IDENTIFIER,
  HELPER_RELATIVE_PATH,
  isNetHelperPath
} from '../scripts/sign-mac.mjs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('scripts/sign-mac.mjs', () => {
  it('builds codesign args preserving mousse-helper identifier with minimal entitlements for Developer ID and ad-hoc', () => {
    const helperPath = '/tmp/Mousse.app/Contents/Resources/net-helper/mousse-helper'
    expect(HELPER_IDENTIFIER).toBe('mousse-helper')
    expect(
      buildHelperCodesignArgs({
        helperPath,
        identity: 'Developer ID Application: RYSPA (259ZR3Z8MC)',
        hardenedRuntime: true,
        keychain: '/tmp/build.keychain-db'
      })
    ).toEqual([
      '--force',
      '--sign',
      'Developer ID Application: RYSPA (259ZR3Z8MC)',
      '--keychain',
      '/tmp/build.keychain-db',
      '--options',
      'runtime',
      '--timestamp',
      '--identifier',
      HELPER_IDENTIFIER,
      '--entitlements',
      HELPER_ENTITLEMENTS_PATH,
      helperPath
    ])

    expect(buildHelperCodesignArgs({ helperPath, identity: '-', hardenedRuntime: true })).toEqual([
      '--force',
      '--sign',
      '-',
      '--identifier',
      HELPER_IDENTIFIER,
      '--entitlements',
      HELPER_ENTITLEMENTS_PATH,
      helperPath
    ])
  })

  it('ignores only mousse-helper while preserving existing ignore rules', () => {
    const ignore = composeIgnore([
      (p: string) => p.endsWith('.pyc'),
      /\/tests\//,
      'skip-me'
    ])
    expect(isNetHelperPath('/a/Mousse.app/Contents/Resources/net-helper/mousse-helper')).toBe(true)
    expect(isNetHelperPath('/a/Mousse.app/Contents/Resources/input-helper/mousse-input')).toBe(false)
    expect(ignore('/a/Mousse.app/Contents/Resources/net-helper/mousse-helper')).toBe(true)
    expect(ignore('/a/foo.pyc')).toBe(true)
    expect(ignore('/a/tests/x.js')).toBe(true)
    expect(ignore('/a/skip-me/file')).toBe(true)
    expect(ignore('/a/Mousse.app/Contents/MacOS/Mousse')).toBe(false)
  })

  it('signs mousse-helper first and tells osx-sign to skip re-signing it', async () => {
    const app = mkdtempSync(join(tmpdir(), 'mousse-sign-mac-'))
    dirs.push(app)
    const helper = join(app, HELPER_RELATIVE_PATH)
    mkdirSync(join(app, 'Contents/Resources/net-helper'), { recursive: true })
    writeFileSync(helper, '')

    const order: string[] = []
    let capturedIgnore: ((p: string) => boolean) | undefined
    const runCodesign = vi.fn((args: string[]) => {
      order.push('codesign-helper')
      expect(args).toContain('--identifier')
      expect(args).toContain(HELPER_IDENTIFIER)
      expect(args).toContain('--entitlements')
      expect(args).toContain(HELPER_ENTITLEMENTS_PATH)
      expect(args.at(-1)).toBe(helper)
    })
    const signAsync = vi.fn(async (opts: { ignore?: (p: string) => boolean }) => {
      order.push('osx-sign-bundle')
      capturedIgnore = opts.ignore
    })

    await signMac(
      {
        app,
        identity: 'Developer ID Application: Test (259ZR3Z8MC)',
        ignore: (p: string) => p.includes('keep-ignored')
      },
      { platformSpecificBuildOptions: { hardenedRuntime: true } },
      { runCodesign, signAsync }
    )

    expect(order).toEqual(['codesign-helper', 'osx-sign-bundle'])
    expect(capturedIgnore?.(helper)).toBe(true)
    expect(capturedIgnore?.(join(app, 'Contents/Resources/keep-ignored'))).toBe(true)
    expect(capturedIgnore?.(join(app, 'Contents/MacOS/Mousse'))).toBe(false)
  })

  it('repeats a step that fails three times at most, and says why when it never works', async () => {
    const app = mkdtempSync(join(tmpdir(), 'mousse-sign-mac-'))
    dirs.push(app)
    mkdirSync(join(app, 'Contents/Resources/net-helper'), { recursive: true })
    writeFileSync(join(app, HELPER_RELATIVE_PATH), '')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const sleep = vi.fn(async () => undefined)
    const failing = (times: number) => {
      let calls = 0
      return vi.fn(() => {
        if (++calls <= times) throw new Error('The timestamp service is not available.')
      })
    }
    const runCodesign = failing(1)
    const bundle = failing(3)
    await signMac({ app, identity: '-' }, {}, { runCodesign, signAsync: async () => bundle(), sleep })
    expect([runCodesign.mock.calls.length, bundle.mock.calls.length]).toEqual([2, 4])

    const never = vi.fn(async () => { throw new Error('no identity found') })
    await expect(signMac({ app, identity: '-' }, {}, { runCodesign: () => undefined, signAsync: never, sleep })).rejects.toThrow('no identity found')
    expect(never).toHaveBeenCalledTimes(4)
  })
})
