import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeps } from './ensure-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
try {
  ensureDeps(root)
} catch (err) {
  console.error(`[dev:mms] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const [{ default: electronPath }, { buildCli }, { developmentDaemonInvocation }] = await Promise.all([
  import('electron'),
  import('./build-cli.mjs'),
  import('./development-runtime.mjs')
])

await buildCli({ watch: false })
const invocation = developmentDaemonInvocation(root)
if (invocation.runtime.sharedGlobalHome) {
  console.error('[dev:mms] WARNING: sharing your real Mousse profile at ~/.mousse; quit the installed app first.')
}
const child = spawn(electronPath, [...invocation.argsPrefix, 'service', 'run'], {
  cwd: root, env: invocation.env, stdio: 'inherit', windowsHide: true
})
child.once('error', (error) => { console.error(error.message); process.exitCode = 1 })
child.once('exit', (code) => { process.exitCode = code ?? 1 })
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal))
}
