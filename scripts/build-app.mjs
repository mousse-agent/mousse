// Builds the app and the CLI into out/. The renderer shares no output folder with the others, so it builds beside
// them. The CLI's bundles come after the main process: some go into out/main, which that build empties first.
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronVite = resolve(root, 'node_modules/electron-vite/bin/electron-vite.js')

function run(args, part) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, MOUSSE_BUILD_PART: part } })
    child.on('error', fail)
    child.on('exit', (code, signal) => code === 0 ? done() : fail(new Error(`The ${part} build failed (${signal ?? `exit ${code}`}).`)))
  })
}

const results = await Promise.allSettled([
  run([electronVite, 'build'], 'renderer'),
  run([electronVite, 'build'], 'main').then(() => run([resolve(root, 'scripts/build-cli.mjs')], 'CLI'))
])
for (const { reason } of results) if (reason) {
  console.error(reason.message)
  process.exitCode = 1
}
