/**
 * electron-vite throws "Electron uninstall" when path.txt / dist/ is missing.
 * npm can skip the postinstall download (cache, ELECTRON_SKIP_BINARY_DOWNLOAD,
 * interrupted install). Re-run Electron's official installer if needed.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function installedElectronBinary(projectRoot = root) {
  const electronDir = join(projectRoot, 'node_modules', 'electron')
  const pathFile = join(electronDir, 'path.txt')
  if (!existsSync(pathFile)) return null
  const name = readFileSync(pathFile, 'utf8').trim()
  if (!name) return null
  const exe = join(electronDir, 'dist', name)
  return existsSync(exe) ? exe : null
}

export function ensureElectron(projectRoot = root) {
  if (installedElectronBinary(projectRoot)) return
  const electronDir = join(projectRoot, 'node_modules', 'electron')
  const installJs = join(electronDir, 'install.js')
  if (!existsSync(installJs)) {
    throw new Error('node_modules/electron is missing — run npm ci')
  }
  console.log('[electron] binary missing — downloading Electron…')
  // GitHub release downloads sometimes fail with a 5xx; retry before giving up.
  const attempts = 3
  let result
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = spawnSync(process.execPath, [installJs], {
      cwd: electronDir,
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '' }
    })
    if (result.status === 0) break
    if (attempt < attempts) {
      const delaySeconds = attempt * 5
      console.log(`[electron] download failed — retrying in ${delaySeconds}s (${attempt}/${attempts - 1})…`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delaySeconds * 1000)
    }
  }
  if (result.status !== 0) {
    throw new Error(
      `Electron install failed (exit ${result.status ?? 'unknown'}). ` +
        'Delete node_modules/electron and run npm ci.'
    )
  }
  if (!installedElectronBinary(projectRoot)) {
    throw new Error('Electron install finished but dist/ is still missing')
  }
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  try {
    ensureElectron()
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  }
}
