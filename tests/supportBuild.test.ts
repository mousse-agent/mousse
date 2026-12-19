import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ownedTemp, type OwnedTemp } from './support/tmp'

const repoRoot = resolve(import.meta.dirname, '..')
const buildSource = readFileSync(join(repoRoot, 'tests/support/build.ts'), 'utf8')
const tempDirs: OwnedTemp[] = []

function makeTemp(prefix: string): OwnedTemp {
  const dir = ownedTemp(prefix)
  tempDirs.push(dir)
  return dir
}

function copyEsbuild(modulesDir: string): void {
  mkdirSync(modulesDir, { recursive: true })
  for (const pkg of ['esbuild', '@esbuild']) {
    cpSync(join(repoRoot, 'node_modules', pkg), join(modulesDir, pkg), { recursive: true })
  }
}

function createCheckout(root: string, label: string, options: { withModules?: boolean; withEsbuild?: boolean } = {}) {
  mkdirSync(join(root, 'tests/support'), { recursive: true })
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: `fixture-${label}`, type: 'module' }) + '\n')
  writeFileSync(join(root, 'tests/support/build.ts'), buildSource)
  // Static imports in build.ts only need the exported names present for sharedBuild/rejection tests.
  writeFileSync(join(root, 'scripts/build-cli.mjs'), 'export const getCliBuildOptions = () => ({}), getCliBundleOptions = () => ({}), getLanFrontWorkerBuildOptions = () => ({})\n')
  writeFileSync(join(root, 'scripts/build-browser-worker.mjs'), 'export const getBrowserWorkerBuildOptions = () => ({})\n')
  writeFileSync(join(root, 'scripts/build-net-native-reader.mjs'), 'export const buildPackagedNativeReader = () => ({})\n')
  const entry = join(root, 'src/index.js')
  writeFileSync(entry, `import { tag } from 'fixture-ext'\nexport const value = tag + ':v1'\n`)
  if (options.withModules !== false) {
    const modules = join(root, 'node_modules')
    mkdirSync(join(modules, 'fixture-ext'), { recursive: true })
    writeFileSync(join(modules, 'fixture-ext/package.json'), JSON.stringify({ name: 'fixture-ext', type: 'module', exports: './index.js' }) + '\n')
    writeFileSync(join(modules, 'fixture-ext/index.js'), `export const tag = '${label}'\n`)
    if (options.withEsbuild !== false) copyEsbuild(modules)
  }
  return {
    root,
    cacheDir: join(root, 'node_modules/.cache/mousse-test-builds'),
    entry,
    importBuild: (): Promise<typeof import('./support/build')> => import(pathToFileURL(join(root, 'tests/support/build.ts')).href)
  }
}

function assertNoSymlinks(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const info = lstatSync(full)
    expect(info.isSymbolicLink(), `unexpected symlink at ${full}`).toBe(false)
    if (info.isDirectory()) assertNoSymlinks(full)
  }
}

function backdate(path: string, msAgo = 2_000): void {
  const then = new Date(Date.now() - msAgo)
  utimesSync(path, then, then)
}

function legacyEntries(): string[] {
  const legacy = join(tmpdir(), 'mousse-test-builds')
  return existsSync(legacy) ? readdirSync(legacy).sort() : []
}

describe('tests/support/build.ts checkout-local cache', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) await tempDirs.pop()!.close()
  })

  it('stores bundles inside each checkout with a module manifest, native external resolution, and no symlinks', async () => {
    const beforeLegacy = legacyEntries()
    const temp = makeTemp('mousse-build-cache-')
    const a = createCheckout(temp.child('a'), 'a')
    const b = createCheckout(temp.child('b'), 'b')
    const buildA = await a.importBuild()
    const buildB = await b.importBuild()

    const outA = await buildA.sharedBuild({
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      entryPoints: [a.entry],
      outfile: 'probe.js'
    })
    const outB = await buildB.sharedBuild({
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      entryPoints: [b.entry],
      outfile: 'probe.js'
    })

    expect(outA.startsWith(a.cacheDir)).toBe(true)
    expect(outB.startsWith(b.cacheDir)).toBe(true)
    expect(JSON.parse(readFileSync(join(a.cacheDir, 'package.json'), 'utf8'))).toEqual({ type: 'module' })
    expect(JSON.parse(readFileSync(join(b.cacheDir, 'package.json'), 'utf8'))).toEqual({ type: 'module' })
    assertNoSymlinks(a.cacheDir)
    assertNoSymlinks(b.cacheDir)

    const modA = await import(pathToFileURL(outA).href)
    const modB = await import(pathToFileURL(outB).href)
    expect(modA.value).toBe('a:v1')
    expect(modB.value).toBe('b:v1')

    // Deleting one checkout's cache leaves the other usable, and rebuilding the deleted one recreates it.
    rmSync(a.cacheDir, { recursive: true, force: true })
    expect(existsSync(a.cacheDir)).toBe(false)
    expect(existsSync(outB)).toBe(true)
    const modBAgain = await import(new URL('?after-delete=1', pathToFileURL(outB)).href)
    expect(modBAgain.value).toBe('b:v1')

    const outAAgain = await buildA.sharedBuild({
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      entryPoints: [a.entry],
      outfile: 'probe.js'
    })
    expect(outAAgain).toBe(outA)
    expect(JSON.parse(readFileSync(join(a.cacheDir, 'package.json'), 'utf8'))).toEqual({ type: 'module' })
    expect(legacyEntries()).toEqual(beforeLegacy)
  })

  it('rebuilds when an input changes and serializes concurrent builds', async () => {
    const temp = makeTemp('mousse-build-rebuild-')
    const checkout = createCheckout(temp.child('rebuild'), 'rebuild')
    backdate(checkout.entry)
    const mod = await checkout.importBuild()
    const options = {
      bundle: true,
      platform: 'node' as const,
      format: 'esm' as const,
      packages: 'external' as const,
      entryPoints: [checkout.entry] as [string],
      outfile: 'concurrent.js'
    }

    const [first, second] = await Promise.all([mod.sharedBuild(options), mod.sharedBuild(options)])
    expect(second).toBe(first)
    expect((await import(new URL('?r=1', pathToFileURL(first)).href)).value).toBe('rebuild:v1')

    writeFileSync(checkout.entry, `import { tag } from 'fixture-ext'\nexport const value = tag + ':v2'\n`)
    backdate(checkout.entry, 1_000)
    const updated = await mod.sharedBuild(options)
    expect(updated).toBe(first)
    expect((await import(new URL('?r=2', pathToFileURL(updated)).href)).value).toBe('rebuild:v2')
  })

  it('rejects missing or linked cache roots before writing anything', async () => {
    const temp = makeTemp('mousse-build-reject-')
    const target = temp.child('link-target')
    mkdirSync(target, { recursive: true })
    // Share esbuild only in the parent so each checkout can load build.ts even when its own node_modules is missing or linked.
    copyEsbuild(temp.child('node_modules'))

    const missing = createCheckout(temp.child('missing'), 'missing', { withModules: false })
    await expect((await missing.importBuild()).productBuild()).rejects.toThrow(/real directory/i)
    expect(existsSync(join(missing.root, 'node_modules'))).toBe(false)

    const linkedModules = createCheckout(temp.child('linked-nm'), 'linked-nm', { withModules: false })
    symlinkSync(target, join(linkedModules.root, 'node_modules'), 'dir')
    await expect((await linkedModules.importBuild()).productBuild()).rejects.toThrow(/real directory/i)
    expect(readdirSync(target)).toEqual([])

    const dangling = createCheckout(temp.child('dangling-nm'), 'dangling-nm', { withModules: false })
    symlinkSync(join(target, 'does-not-exist'), join(dangling.root, 'node_modules'), 'dir')
    await expect((await dangling.importBuild()).productBuild()).rejects.toThrow(/real directory/i)

    const linkedCache = createCheckout(temp.child('linked-cache'), 'linked-cache', { withEsbuild: false })
    symlinkSync(target, join(linkedCache.root, 'node_modules/.cache'), 'dir')
    await expect((await linkedCache.importBuild()).productBuild()).rejects.toThrow(/real directory/i)
    expect(readdirSync(target)).toEqual([])

    const linkedRoot = createCheckout(temp.child('linked-root'), 'linked-root', { withEsbuild: false })
    mkdirSync(join(linkedRoot.root, 'node_modules/.cache'), { recursive: true })
    symlinkSync(target, linkedRoot.cacheDir, 'dir')
    await expect((await linkedRoot.importBuild()).productBuild()).rejects.toThrow(/real directory/i)
    expect(readdirSync(target)).toEqual([])

    const linkedManifest = createCheckout(temp.child('linked-manifest'), 'linked-manifest', { withEsbuild: false })
    mkdirSync(linkedManifest.cacheDir, { recursive: true })
    const targetManifest = join(target, 'package.json')
    writeFileSync(targetManifest, '{"sentinel":true}\n')
    symlinkSync(targetManifest, join(linkedManifest.cacheDir, 'package.json'))
    await expect((await linkedManifest.importBuild()).productBuild()).rejects.toThrow(/real file/i)
    expect(readFileSync(targetManifest, 'utf8')).toBe('{"sentinel":true}\n')
  })
})
