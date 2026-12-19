import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureDeps, recordNodePtyTarget } from './ensure-deps.mjs'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function rebuildNative(projectRoot = defaultRoot, options = {}) {
  const root = resolve(projectRoot)
  const platform = options.platform ?? process.platform
  const arch = (options.arch ?? process.arch) === 'arm64' ? 'arm64' : 'x64'
  ensureDeps(root, options)

  if (platform !== 'win32') {
    console.log(
      `Using node-pty prebuild for ${platform}-${arch}; ` +
        'Windows MSBuild rebuild skipped.'
    )
    return { rebuilt: false, target: 'prebuild', platform, arch }
  }

  const electronVersion = JSON.parse(
    readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')
  ).version
  const msbuild =
    options.msbuild ??
    process.env.MSBUILD_PATH ??
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\MSBuild\\Current\\Bin\\MSBuild.exe'
  const nodePtyDir = join(root, 'node_modules/node-pty')
  const runConfigure =
    options.runConfigure ??
    (() => {
      const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
      const res = spawnSync(
        npx,
        ['node-gyp', 'configure', `--target=${electronVersion}`, `--arch=${arch}`, '--dist-url=https://electronjs.org/headers'],
        { cwd: nodePtyDir, stdio: 'inherit', shell: process.platform === 'win32' }
      )
      return res.status ?? 1
    })
  const runMsbuild =
    options.runMsbuild ??
    (() => {
      const res = spawnSync(
        msbuild,
        [
          'build/binding.sln',
          '/t:Rebuild',
          '/p:Configuration=Release',
          `/p:Platform=${arch === 'arm64' ? 'ARM64' : 'x64'}`,
          '/p:SpectreMitigation=false',
          '/p:GenerateDebugInformation=false',
          '/p:DebugSymbols=false',
          '/p:DebugType=None',
          '/p:LinkIncremental=false',
          '/m'
        ],
        { cwd: nodePtyDir, stdio: 'inherit' }
      )
      return res.status ?? 1
    })

  console.log(`Rebuilding node-pty for Electron ${electronVersion} (${arch})...`)

  const configureStatus = runConfigure()
  if (configureStatus !== 0) {
    throw new Error(`node-gyp configure failed (exit ${configureStatus}).`)
  }
  const msbuildStatus = runMsbuild()
  if (msbuildStatus !== 0) {
    throw new Error(`MSBuild node-pty rebuild failed (exit ${msbuildStatus}).`)
  }

  // Track the Windows Electron ABI rebuild separately from the npm dependency receipt
  // so switching back to dev never wipes node_modules.
  recordNodePtyTarget(root, {
    target: 'electron',
    electronVersion,
    arch
  })
  console.log('Native rebuild complete.')
  return { rebuilt: true, target: 'electron', electronVersion, arch }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    rebuildNative(defaultRoot)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
