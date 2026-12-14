// Throwaway Electron 44 check (never merged): does a browser profile Electron 44 wrote still open in Electron 43
// (a rollback), and do its sign-ins survive? Controls: 44 reading its own profile, 43 reading its own.
// Usage: node profile-rollback.mjs <electron 44 binary> <electron 43 binary> <work dir>
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync } from 'node:fs'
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

function step(binary, mode, profile, name) {
  const out = join(work, `${name}.json`)
  const args = [main, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), mode, profile, url, out]
  const run = spawnSync(binary, args, { encoding: 'utf8', timeout: 90000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } })
  let result
  try { result = JSON.parse(readFileSync(out, 'utf8')) } catch { result = { noResult: true } }
  return { status: run.status, ...result, log: (run.stderr || '').split('\n').filter((line) => /error|fail|version|incompatible|downgrade/i.test(line)).slice(-15) }
}

const report = {}
const written44 = join(work, 'profile-44')
report.write44 = step(e44, 'write', written44, 'write44')
cpSync(written44, join(work, 'profile-44-control'), { recursive: true })
cpSync(written44, join(work, 'profile-44-rollback'), { recursive: true })
report.read44 = step(e44, 'read', join(work, 'profile-44-control'), 'read44')
report.read43from44 = step(e43, 'read', join(work, 'profile-44-rollback'), 'read43from44')
const written43 = join(work, 'profile-43')
report.write43 = step(e43, 'write', written43, 'write43')
report.read43 = step(e43, 'read', written43, 'read43')
server.close()
console.log(JSON.stringify(report, null, 2))
const signedIn = (read) => ({ cookies: (read.cookies ?? []).map((c) => c.name).sort().join(','), localStorage: read.page?.localStorage ?? null, indexedDB: read.page?.indexedDB ?? null })
console.log('summary', JSON.stringify({ control44: signedIn(report.read44), rollback43: signedIn(report.read43from44), control43: signedIn(report.read43) }))
process.exit(report.write44.status === 0 && report.read44.status === 0 ? 0 : 1)
