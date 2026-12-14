// Throwaway Electron 44 check (never merged): run inside a packaged Mousse with ELECTRON_RUN_AS_NODE=1.
// Loads the packaged native modules from the app's own resources and opens a real terminal with node-pty.
// Usage: <packaged electron> native-smoke.cjs <resources dir>
const { createRequire } = require('node:module')
const { existsSync, readdirSync } = require('node:fs')
const path = require('node:path')

const resources = process.argv[2]
const report = { electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules, chrome: process.versions.chrome, platform: process.platform, arch: process.arch, loaded: {}, failed: {} }
const appRequire = createRequire(path.join(resources, 'app.asar', 'package.json'))

function attempt(name, load) {
  try {
    report.loaded[name] = load() ?? true
  } catch (error) {
    report.failed[name] = String(error && error.stack || error).slice(0, 600)
  }
}

attempt('koffi', () => appRequire('koffi').version ?? 'loaded')
attempt('node-datachannel', () => typeof appRequire('node-datachannel').PeerConnection)
attempt('sharp', () => appRequire('sharp').versions)
const netNative = path.join(resources, 'app.asar.unpacked', 'out', 'net-native', `${process.platform}-${process.arch}`)
if (existsSync(netNative)) {
  for (const file of readdirSync(netNative).filter((name) => name.endsWith('.node'))) {
    attempt(`net-native/${file}`, () => { const m = { exports: {} }; process.dlopen(m, path.join(netNative, file)); return Object.keys(m.exports).length })
  }
} else {
  report.notShipped = `no net-native reader for ${process.platform}-${process.arch}`
}

let ptyDone
attempt('node-pty', () => {
  const pty = appRequire('node-pty')
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/c', 'echo terminal-ok-%PROCESSOR_ARCHITECTURE%'] : ['-c', 'echo terminal-ok-$(uname -m)']
  const terminal = pty.spawn(shell, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env })
  let output = ''
  ptyDone = new Promise((resolve) => {
    const timer = setTimeout(() => { report.failed.terminal = `timed out; output so far: ${JSON.stringify(output)}`; try { terminal.kill() } catch {} ; resolve() }, 20000)
    terminal.onData((data) => { output += data })
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer)
      if (/terminal-ok-/.test(output)) report.loaded.terminal = { exitCode, output: output.trim().slice(0, 200) }
      else report.failed.terminal = `exit ${exitCode} without the marker: ${JSON.stringify(output.slice(0, 300))}`
      resolve()
    })
  })
  return 'spawned'
})

Promise.resolve(ptyDone).then(() => {
  console.log(JSON.stringify(report, null, 2))
  process.exit(Object.keys(report.failed).length ? 1 : 0)
})
