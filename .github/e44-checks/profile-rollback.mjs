// Throwaway Electron 44 check (never merged): does a browser profile Electron 44 wrote still open in Electron 43
// (a rollback), and do its sign-ins survive? Controls: 44 reading its own profile, 43 reading its own.
// Usage: node profile-rollback.mjs <electron 44 binary> <electron 43 binary> <work dir>
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [e44, e43, workArg] = process.argv.slice(2)
const work = resolve(workArg)
mkdirSync(work, { recursive: true })
const main = fileURLToPath(new URL('profile-main.cjs', import.meta.url))
const server = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end('<!doctype html><title>sign-in page</title><p>page') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const url = `http://127.0.0.1:${server.address().port}/`

// Does each binary start at all? As Node, and as Electron with a one-line main.
const probe = join(work, 'probe-main.cjs')
writeFileSync(probe, "console.log('probe main ran', process.versions.electron); require('electron').app.whenReady().then(() => require('electron').app.exit(0))\n")
for (const [label, binary] of [['44', e44], ['43', e43]]) {
  const asNode = spawnSync(binary, ['-e', 'console.log(process.versions.electron)'], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 60000 })
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  const asApp = spawnSync(binary, [probe, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], { encoding: 'utf8', cwd: work, env, timeout: 60000, windowsHide: true })
  console.log('probe', label, JSON.stringify({ asNode: { status: asNode.status, error: asNode.error && String(asNode.error), out: (asNode.stdout + asNode.stderr).slice(-500) }, asApp: { status: asApp.status, error: asApp.error && String(asApp.error), out: (asApp.stdout + asApp.stderr).slice(-1500) } }))
}

// Async, so this process's page server keeps answering while Electron loads the page.
async function step(binary, mode, profile, name) {
  const out = join(work, `${name}.json`)
  // The parameters go in a file: on Windows, Electron exited -1 at once with no output when they were arguments.
  const params = join(work, `${name}.params.json`)
  writeFileSync(params, JSON.stringify({ mode, userData: profile, url, out }))
  const args = [main, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), params]
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.ELECTRON_ENABLE_LOGGING = '1'
  const child = spawn(binary, args, { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stdout.on('data', (bytes) => { stderr = (stderr + bytes).slice(-20000) })
  child.stderr.on('data', (bytes) => { stderr = (stderr + bytes).slice(-20000) })
  child.on('error', (error) => { stderr += 'spawn error: ' + String(error) })
  const timer = setTimeout(() => child.kill('SIGKILL'), 90000)
  const status = await new Promise((done) => child.on('exit', (code, signal) => done(code ?? signal)))
  clearTimeout(timer)
  const run = { status, stderr }
  let result
  try { result = JSON.parse(readFileSync(out, 'utf8')) } catch { result = { noResult: true } }
  const outcome = { status: run.status, ...result, log: (run.stderr || '').split('\n').filter((line) => /error|fail|version|incompatible|downgrade/i.test(line)).slice(-15) }
  if (outcome.status !== 0) outcome.stderrTail = run.stderr.slice(-3000)
  console.log(name, JSON.stringify(outcome))
  return outcome
}

const report = {}
const written44 = join(work, 'profile-44')
report.write44 = await step(e44, 'write', written44, 'write44')
mkdirSync(written44, { recursive: true })
cpSync(written44, join(work, 'profile-44-control'), { recursive: true })
cpSync(written44, join(work, 'profile-44-rollback'), { recursive: true })
report.read44 = await step(e44, 'read', join(work, 'profile-44-control'), 'read44')
report.read43from44 = await step(e43, 'read', join(work, 'profile-44-rollback'), 'read43from44')
const written43 = join(work, 'profile-43')
report.write43 = await step(e43, 'write', written43, 'write43')
report.read43 = await step(e43, 'read', written43, 'read43')
server.close()
console.log(JSON.stringify(report, null, 2))
const signedIn = (read) => ({ cookies: (read.cookies ?? []).map((c) => c.name).sort().join(','), localStorage: read.page?.localStorage ?? null, indexedDB: read.page?.indexedDB ?? null })
console.log('summary', JSON.stringify({ control44: signedIn(report.read44), rollback43: signedIn(report.read43from44), control43: signedIn(report.read43) }))
process.exit(report.write44.status === 0 && report.read44.status === 0 ? 0 : 1)
