import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildPiRuntime, PI_EXTENSION_FILE, runtimeProblems } from '../../scripts/build-pi-runtime.mjs'

// The packaged runtime must hold every package Pi loads: Node would otherwise find a missing one
// in any node_modules above it (the repository's, the user's home) and hide the gap until a user's
// machine has none.

const repoRoot = resolve(__dirname, '..', '..')
let out: string
let pi: string

beforeAll(async () => {
  out = join(mkdtempSync(join(tmpdir(), 'mousse-pi-runtime-')), 'pi-runtime')
  pi = join(out, 'pi-coding-agent')
  await buildPiRuntime(repoRoot, { out })
}, 60_000)

afterAll(() => {
  rmSync(resolve(out, '..'), { recursive: true, force: true })
})

describe('Pi runtime build', () => {
  it('ships the bundle, the packages it loads, the themes and Mousse\'s extension, with nothing missing', () => {
    expect(JSON.parse(readFileSync(join(out, 'runtime.json'), 'utf8')).packages).toEqual({
      typebox: expect.any(String),
      jiti: expect.any(String),
      '@silvia-odwyer/photon-node': expect.any(String)
    })
    for (const path of ['dist/bundle/rpc-entry.js', 'dist/modes/interactive/theme/dark.json', 'node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm'])
      expect(existsSync(join(pi, path)), path).toBe(true)
    expect(readFileSync(join(out, PI_EXTENSION_FILE), 'utf8')).toContain('mousse-extension')
    expect(runtimeProblems(pi)).toEqual([])
  })

  it('reports a package the bundle imports that is not shipped', () => {
    const jiti = join(pi, 'node_modules/jiti')
    renameSync(jiti, `${jiti}-away`)
    try {
      expect(runtimeProblems(pi)).toEqual(["Pi's bundle imports jiti"])
    } finally {
      renameSync(`${jiti}-away`, jiti)
    }
  })

  it('reports a dependency a shipped package declares that is not shipped', () => {
    const manifest = join(pi, 'node_modules/typebox/package.json')
    const original = readFileSync(manifest, 'utf8')
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), dependencies: { 'left-pad': '1.3.0' } }))
    try {
      expect(runtimeProblems(pi)).toEqual(['typebox depends on left-pad'])
    } finally {
      writeFileSync(manifest, original)
    }
  })

  it('ignores imports the bundle guards as optional', () => {
    const chunk = join(pi, 'dist/bundle/chunks/zz-mousse-optional.js')
    appendFileSync(chunk, 'try{__require("bufferutil")}catch{}\n')
    try {
      expect(runtimeProblems(pi)).toEqual([])
    } finally {
      rmSync(chunk)
    }
  })

  // In a checkout the runtime sits under the repository's node_modules, which hold another copy of
  // Pi's packages. The extension must still get the modules Pi itself runs (its `virtualModules`),
  // as in the packaged app: never a native import that resolves them from disk, file by file.
  it('loads the extension with the modules Pi runs, even with Pi\'s packages in a node_modules above it', async () => {
    // Control: Node resolves Pi's packages from inside the repository (its node_modules).
    expect(existsSync(join(repoRoot, 'node_modules/@earendil-works/pi-ai/package.json'))).toBe(true)
    mkdirSync(join(repoRoot, 'out'), { recursive: true })
    const parent = mkdtempSync(join(repoRoot, 'out', 'pi-runtime-test-'))
    try {
      const local = join(parent, 'pi-runtime')
      await buildPiRuntime(repoRoot, { out: local })
      const agentDir = join(parent, 'agent')
      mkdirSync(agentDir)
      const run = spawnSync(process.execPath, [
        join(local, 'pi-coding-agent/dist/bundle/rpc-entry.js'),
        '--provider', 'openai', '--model', 'gpt-4o-mini', '--no-session', '--no-extensions', '-e', join(local, PI_EXTENSION_FILE),
        '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve'
      ], {
        // No bridge: the extension stops right after its imports load, and Pi exits.
        env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: join(local, 'pi-coding-agent'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', JITI_DEBUG: '1' },
        input: '', encoding: 'utf8', timeout: 60_000
      })
      // jiti's debug lines, without their colours.
      const log = `${run.stdout}${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, '')
      expect(log).toContain('MOUSSE_PI_BRIDGE is not set')
      expect(log).toMatch(/\[virtual\] @earendil-works\/pi-ai/)
      expect(log).not.toMatch(/\[native\] \[import\] \S*mousse-extension/)
    } finally {
      rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }, 120_000)
})
