// Runs commands at the same time, each to its end, and fails when any of them fails.
//
//   node scripts/side-by-side.mjs "app=npm run build" "helper=node scripts/build-net-helper.mjs --require"
//
// Each line of output starts with the name of the command it came from.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const commands = process.argv.slice(2).map((arg) => /^([\w-]+)=(.+)$/s.exec(arg)?.slice(1) ?? [])
if (!commands.length || commands.some(([name]) => !name)) {
  console.error('Usage: node scripts/side-by-side.mjs "<name>=<command>" ...')
  process.exit(2)
}

const started = Date.now()
const results = await Promise.all(
  commands.map(
    ([name, command]) =>
      new Promise((done) => {
        const child = spawn(command, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        for (const stream of ['stdout', 'stderr'])
          createInterface({ input: child[stream], crlfDelay: Infinity }).on('line', (line) => process[stream].write(`[${name}] ${line}\n`))
        const end = (failure) => {
          console.log(`[${name}] ${failure ?? 'done'} after ${Math.round((Date.now() - started) / 1000)}s`)
          done({ name, failure })
        }
        child.on('error', (error) => end(error.message))
        child.on('close', (code, signal) => end(code === 0 ? undefined : `failed (${signal ?? `exit ${code}`})`))
      })
  )
)
const failed = results.filter((result) => result.failure)
if (failed.length) {
  console.error(`Failed: ${failed.map((result) => result.name).join(', ')}`)
  process.exitCode = 1
}
