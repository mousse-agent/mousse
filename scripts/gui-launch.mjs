import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { linuxGuiLaunchArgs, linuxGuiLaunchEnv } from './linux-gui-launch.mjs'

const args = linuxGuiLaunchArgs(process.argv.slice(2))
const child = spawn(process.execPath, [fileURLToPath(new URL('../node_modules/electron-vite/bin/electron-vite.js', import.meta.url)), ...args], { stdio: 'inherit', env: linuxGuiLaunchEnv(args) })
child.on('error', error => { console.error(error); process.exitCode = 1 })
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1 })
