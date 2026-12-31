// Writes out/pi-runtime/: the files Mousse needs to run Pi's agent as its own process.
//
//   pi-coding-agent/package.json, pi-coding-agent/dist/bundle/**   the pinned CLI bundle (rpc-entry.js and its chunks)
//   pi-coding-agent/node_modules/<package>/**                      the packages the bundle still imports (RUNTIME_PACKAGES)
//   pi-coding-agent/dist/modes/interactive/theme/*.json             the built-in themes RPC mode loads at startup
//   mousse-extension.js, package.json                              Mousse's extension, bundled on its own (see PI_EXTENSION_FILE)
//   runtime.json                                                   the versions copied
//
// The runtime is launched from these files on disk, as its own process; packaged builds unpack
// them from the asar (asarUnpack).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The extension's file name, beside a `package.json` that does not say `"type": "module"`. Pi loads
 * extensions with jiti, which imports a `.mjs` file (or a `.js` one in a module package) natively:
 * Node then resolves `@earendil-works/*` and `typebox` from any node_modules above the runtime (in a
 * checkout, the repository's), loading a second copy of Pi's packages, file by file, with registries
 * of their own. Any other file jiti compiles, and its imports get the modules Pi itself runs (its
 * `virtualModules`), as in the packaged app, where nothing above the runtime has them.
 */
export const PI_EXTENSION_FILE = 'mousse-extension.js'
/** The `package.json` beside the extension (see {@link PI_EXTENSION_FILE}). */
export const PI_EXTENSION_PACKAGE = `${JSON.stringify({ private: true, type: 'commonjs' }, null, 2)}
`

/** Modules Pi hands to extensions (its `virtualModules`); other imports must be built-ins or bundled here. */
const PI_PROVIDED = /^(?:@earendil-works\/[^/]+|typebox|@sinclair\/typebox)(?:\/|$)/

/**
 * `test: true` builds the extension with its test seams on (`__MOUSSE_PI_TEST__`, e.g. a log of the
 * requests its guard let through); the shipped build has them off and drops their code.
 */
export function getPiExtensionBuildOptions(projectRoot = root, options = {}) {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/harness/pi/extension/index.ts')],
    outfile: resolve(projectRoot, 'out/pi-runtime', PI_EXTENSION_FILE),
    bundle: true, platform: 'node', format: 'esm', target: 'node22', sourcemap: false,
    define: { __MOUSSE_PI_TEST__: options.test ? 'true' : 'false' },
    plugins: [{
      name: 'pi-extension-imports',
      setup(api) {
        api.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.kind === 'entry-point' || isAbsolute(args.path)) return undefined
          // Bundle the Gateway SDK and its dependencies. Only Pi modules resolve at runtime.
          if (args.path === '@ai-sdk/gateway' || args.importer.split(/[\\/]/).includes('node_modules')) return undefined
          if (PI_PROVIDED.test(args.path)) return { path: args.path, external: true }
          if (args.path.startsWith('node:') || builtinModules.includes(args.path)) return { path: args.path, external: true }
          return { errors: [{ text: `Unsupported import in Mousse's Pi extension: ${args.path}` }] }
        })
      }
    }]
  }
}

/** Packages the bundle imports at run time, copied beside it (jiti loads extensions; photon-node resizes images). */
export const RUNTIME_PACKAGES = ['typebox', 'jiti', '@silvia-odwyer/photon-node']
/** Imports guarded with try/catch (Pi's bundle) that Mousse does not ship. */
export const OPTIONAL_IMPORTS = ['@aws-sdk/signature-v4-crt', 'bufferutil', 'kerberos', 'utf-8-validate']

/** `<from>/node_modules/<name>` or the nearest one above it, as Node resolves a bare import. */
function packageDir(from, name) {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dirname(directory) === directory) throw new Error(`Pi runtime: ${name} is not installed`)
  }
}

/** A package's published files without maps or type declarations. */
function copyPackage(source, target) {
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  const entries = manifest.files ? ['package.json', ...manifest.files] : readdirSync(source).filter((name) => name !== 'node_modules')
  mkdirSync(target, { recursive: true })
  for (const entry of entries) {
    if (!existsSync(join(source, entry))) continue
    cpSync(join(source, entry), join(target, entry), { recursive: true, filter: (path) => !/\.(map|d\.[cm]?ts)$/.test(path) })
  }
  return manifest.version
}

/** Bare specifiers the bundle imports (static, dynamic, and `require` under any esbuild alias) that are not Node built-ins. */
export function bundleImports(bundleDir) {
  const found = new Set()
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|(?:\b|__)require\d*\s*\(\s*)"((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[\w.-]+)*)"/g
  const files = readdirSync(bundleDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
  for (const file of files)
    for (const match of readFileSync(join(file.parentPath, file.name), 'utf8').matchAll(pattern)) {
      const specifier = match[1]
      if (!builtinModules.includes(specifier) && !builtinModules.includes(specifier.split('/')[0])) found.add(specifier)
    }
  return [...found].sort()
}

export function packageName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * What would fail at run time in the runtime at `packageRoot`: a bare import of Pi's bundle whose
 * package is not inside the runtime, or a dependency a shipped package declares that is not
 * shipped. Node would otherwise find a missing package in any node_modules above the runtime (the
 * repository's, the user's home) and hide the gap.
 */
export function runtimeProblems(packageRoot) {
  const problems = []
  const shipped = (name) => existsSync(join(packageRoot, 'node_modules', name, 'package.json'))
  const imports = bundleImports(join(packageRoot, 'dist', 'bundle')).filter((specifier) => !OPTIONAL_IMPORTS.includes(packageName(specifier)))
  for (const specifier of imports) if (!shipped(packageName(specifier))) problems.push(`Pi's bundle imports ${specifier}`)
  for (const name of new Set(imports.map(packageName))) {
    if (!shipped(name)) continue
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'node_modules', name, 'package.json'), 'utf8'))
    const optionalPeers = manifest.peerDependenciesMeta ?? {}
    const dependencies = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}).filter((peer) => !optionalPeers[peer]?.optional)
    ]
    for (const dependency of dependencies) if (!shipped(dependency)) problems.push(`${name} depends on ${dependency}`)
  }
  return problems
}

export async function buildPiRuntime(projectRoot = root, options = {}) {
  const out = options.out ?? resolve(projectRoot, 'out/pi-runtime')
  const pi = resolve(projectRoot, 'node_modules/@earendil-works/pi-coding-agent')
  if (!existsSync(join(pi, 'dist/bundle/rpc-entry.js'))) throw new Error('Pi runtime: @earendil-works/pi-coding-agent is not installed (run npm ci)')

  rmSync(out, { recursive: true, force: true })
  const target = join(out, 'pi-coding-agent')
  mkdirSync(target, { recursive: true })
  cpSync(join(pi, 'package.json'), join(target, 'package.json'))
  cpSync(join(pi, 'dist/bundle'), join(target, 'dist/bundle'), { recursive: true, filter: (path) => !path.endsWith('.map') })
  // RPC mode still loads the built-in theme files at startup.
  for (const theme of ['dark.json', 'light.json'])
    cpSync(join(pi, 'dist/modes/interactive/theme', theme), join(target, 'dist/modes/interactive/theme', theme))
  const versions = {}
  for (const name of RUNTIME_PACKAGES) versions[name] = copyPackage(packageDir(pi, name), join(target, 'node_modules', name))
  if (!existsSync(join(target, 'node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm'))) throw new Error('Pi runtime: photon-node has no wasm')
  const problems = runtimeProblems(target)
  if (problems.length) throw new Error(`Pi runtime: packages Mousse does not ship would be loaded: ${problems.join('; ')}`)

  // Loaded here so the check script can import this module where esbuild has no native binary.
  const { build } = await import('esbuild')
  await build({ ...getPiExtensionBuildOptions(projectRoot), outfile: join(out, PI_EXTENSION_FILE) })
  writeFileSync(join(out, 'package.json'), PI_EXTENSION_PACKAGE)
  const { version } = JSON.parse(readFileSync(join(pi, 'package.json'), 'utf8'))
  writeFileSync(join(out, 'runtime.json'), `${JSON.stringify({ pi: version, packages: versions }, null, 2)}
`)
  return { out, version }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { out, version } = await buildPiRuntime()
  console.log(`Built Pi ${version} runtime in ${out}`)
}
