import { lstat, rm, statfs } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeps } from './ensure-deps.mjs'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
ensureDeps(projectRoot)

const nodeModules = resolve(projectRoot, 'node_modules')
const viteCache = resolve(nodeModules, '.vite')
if (dirname(viteCache) !== nodeModules || viteCache !== join(nodeModules, '.vite')) {
  throw new Error(`Refusing unsafe Vite cache path: ${viteCache}`)
}

let cleared = false
try {
  const info = await lstat(viteCache)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Refusing unsafe Vite cache path (symlink or non-directory): ${viteCache}`)
  }
  await rm(viteCache, { recursive: true, force: true })
  cleared = true
} catch (error) {
  if (!error || error.code !== 'ENOENT') throw error
}

const filesystem = await statfs(projectRoot)
const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize)
// Current x64 packaging peaks around 1.1 GiB (unpacked app + NSIS archive and
// compiler mmap). Leave additional headroom for filesystem and bundle changes.
const minimumBytes = 1.25 * 1024 ** 3
const formatGiB = (bytes) => (bytes / 1024 ** 3).toFixed(2)

console.log(
  cleared
    ? '[prepare-package] Cleared the reproducible Vite dependency cache.'
    : '[prepare-package] No Vite dependency cache to clear.'
)
console.log(`[prepare-package] ${formatGiB(freeBytes)} GiB free on the packaging drive.`)

if (freeBytes < minimumBytes) {
  throw new Error(
    `Windows packaging needs at least ${formatGiB(minimumBytes)} GiB free; ` +
    `only ${formatGiB(freeBytes)} GiB is available. NSIS otherwise fails with ` +
    `'Internal compiler error #12345: error creating mmap'.`
  )
}
