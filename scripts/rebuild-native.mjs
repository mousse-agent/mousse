import { execSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeps } from './ensure-deps.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
ensureDeps(root)

const electronVersion = JSON.parse(
  readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')
).version

const msbuild =
  process.env.MSBUILD_PATH ??
  'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\MSBuild\\Current\\Bin\\MSBuild.exe'

const nodePtyDir = join(root, 'node_modules/node-pty')

if (process.platform !== 'win32') {
  console.log(
    `Using node-pty prebuild for ${process.platform}-${process.arch}; ` +
      'Windows MSBuild rebuild skipped.'
  )
  process.exit(0)
}

// For this computer's architecture: each Windows target is packaged on a computer of its own (x64 or arm64).
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
console.log(`Rebuilding node-pty for Electron ${electronVersion} (${arch})...`)

execSync(
  `npx node-gyp configure --target=${electronVersion} --arch=${arch} --dist-url=https://electronjs.org/headers`,
  { cwd: nodePtyDir, stdio: 'inherit', shell: true }
)

const msbuildResult = spawnSync(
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

if (msbuildResult.status !== 0) {
  process.exit(msbuildResult.status ?? 1)
}

console.log('Native rebuild complete.')
