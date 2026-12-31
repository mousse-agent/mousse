// Builds the app and the CLI into out/. The renderer shares no output folder with the others, so it builds beside
// them. The CLI's bundles come after the main process: some go into out/main, which that build empties first.
//
// electron-vite 5 copies its config into a file here, named by the millisecond, and deletes it once read. Two builds
// that do so in the same millisecond share that file and both fail, so the main process starts once the renderer,
// which takes longest, has read its config (electron.vite.config.ts says so).
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const electronVite = resolve(root, 'node_modules/electron-vite/bin/electron-vite.js')

function run(args, part, configRead) {
  return new Promise((done, fail) => {
    const stdio = configRead ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit'
    const child = spawn(process.execPath, args, { cwd: root, stdio, env: { ...process.env, MOUSSE_BUILD_PART: part } })
    // One that ends without a word lets the other start too.
    if (configRead) for (const event of ['message', 'error', 'exit']) child.once(event, configRead)
    child.on('error', fail)
    child.on('exit', (code, signal) => code === 0 ? done() : fail(new Error(`The ${part} build failed (${signal ?? `exit ${code}`}).`)))
  })
}

let configRead
const rendererConfigRead = new Promise((done) => { configRead = done })
const results = await Promise.allSettled([
  run([electronVite, 'build'], 'renderer', configRead),
  rendererConfigRead.then(() => run([electronVite, 'build'], 'main')).then(() => run([resolve(root, 'scripts/build-cli.mjs')], 'CLI'))
])
for (const { reason } of results) if (reason) {
  console.error(reason.message)
  process.exitCode = 1
}
