// Custom macOS signing hook for electron-builder (`mac.sign`).
//
// Signs `Contents/Resources/net-helper/mousse-helper` with minimal entitlements (no Electron JIT, unsigned memory,
// library-validation, camera, or microphone entitlements) while preserving the `mousse-helper` signing identifier so
// existing Developer ID "Mousse Net" Keychain ACLs remain readable across updates, then delegates the rest of the
// bundle to `@electron/osx-sign` while ignoring that file so `Mousse.app` is signed once and seals the helper without
// overwriting its signature or entitlements.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

// Keep bare `mousse-helper` until mousse-net migrates off legacy SecKeychain ACLs: changing this identifier turns
// existing Developer ID "Mousse Net" Keychain items into identity_lost (exit 20) and retires pairings.
export const HELPER_IDENTIFIER = 'mousse-helper'
export const HELPER_RELATIVE_PATH = 'Contents/Resources/net-helper/mousse-helper'
export const HELPER_ENTITLEMENTS_PATH = join(project, 'build', 'entitlements.net-helper.mac.plist')

/** True when `filePath` is the packaged macOS `mousse-helper` binary. */
export function isNetHelperPath(filePath) {
  return filePath.replace(/\\/g, '/').endsWith(`/${HELPER_RELATIVE_PATH}`)
}

/**
 * Wraps an existing `@electron/osx-sign` `ignore` option so `mousse-helper` is skipped during bundle signing
 * (preserving its identifier and minimal entitlements) while keeping every caller-provided ignore rule intact.
 */
export function composeIgnore(existing) {
  const matchOne = (rule, filePath) => {
    if (typeof rule === 'function') return Boolean(rule(filePath))
    if (rule instanceof RegExp) return rule.test(filePath)
    if (typeof rule === 'string') return filePath.includes(rule)
    return false
  }
  const rules = Array.isArray(existing) ? existing : existing != null ? [existing] : []
  return (filePath) => isNetHelperPath(filePath) || rules.some((rule) => matchOne(rule, filePath))
}

/** Builds `codesign` arguments for `mousse-helper`. */
export function buildHelperCodesignArgs({
  helperPath,
  identity,
  entitlementsPath = HELPER_ENTITLEMENTS_PATH,
  hardenedRuntime = false,
  keychain
}) {
  const signingIdentity = identity || '-'
  const isAdHoc = signingIdentity === '-'
  const args = ['--force', '--sign', signingIdentity]
  if (keychain) args.push('--keychain', keychain)
  if (!isAdHoc && hardenedRuntime) args.push('--options', 'runtime', '--timestamp')
  args.push('--identifier', HELPER_IDENTIFIER, '--entitlements', entitlementsPath, helperPath)
  return args
}

function defaultRunCodesign(args) {
  const result = spawnSync('codesign', args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`codesign failed for mousse-helper (exit ${result.status ?? 'unknown'})`)
  }
}

function defaultSignAsync(opts) {
  const { signAsync } = require('@electron/osx-sign')
  return signAsync(opts)
}

/** Waits before each repeat: electron-builder's own, for the signing this hook replaces (Apple's timestamp server fails at times). */
const RETRY_WAITS_MS = [5_000, 10_000, 15_000]

async function withRetries(step, sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step()
    } catch (error) {
      if (attempt >= RETRY_WAITS_MS.length) throw error
      console.warn(`Signing failed, trying again: ${error instanceof Error ? error.message : String(error)}`)
      await sleep(RETRY_WAITS_MS[attempt])
    }
  }
}

export default async function signMac(opts, packager, deps = {}) {
  const exists = deps.existsSync ?? existsSync
  const runCodesign = deps.runCodesign ?? defaultRunCodesign
  const signAsync = deps.signAsync ?? defaultSignAsync
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))

  const helperPath = join(opts.app, HELPER_RELATIVE_PATH)
  const hardenedRuntime = Boolean(opts.optionsForFile?.(opts.app)?.hardenedRuntime ?? packager?.platformSpecificBuildOptions?.hardenedRuntime)

  if (exists(helperPath)) {
    const args = buildHelperCodesignArgs({
      helperPath,
      identity: opts.identity,
      entitlementsPath: HELPER_ENTITLEMENTS_PATH,
      hardenedRuntime,
      keychain: opts.keychain
    })
    await withRetries(() => runCodesign(args), sleep)
  }

  return withRetries(() => signAsync({ ...opts, ignore: composeIgnore(opts.ignore) }), sleep)
}
