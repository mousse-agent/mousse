// The computer a load run is on: which processors each part gets, and what the parts and everything else use of them.
import { readdirSync, readFileSync, statfsSync } from 'node:fs'
import { cpus, loadavg, totalmem } from 'node:os'
import { Missing } from './lib.mjs'

const text = (file) => readFileSync(file, 'utf8')
/** "0-2,5" as numbers, as the kernel writes lists of processors. */
export const numbers = (list) => list.trim().split(',').flatMap((part) => {
  const [from, to = from] = part.split('-').map(Number)
  return Array.from({ length: to - from + 1 }, (_, n) => from + n)
})

/** The processors this program may use, each core once, with all processors of that core. */
export function coresHere() {
  const cores = new Map()
  for (const cpu of numbers(/^Cpus_allowed_list:\s*(.+)$/m.exec(text('/proc/self/status'))[1])) {
    const siblings = text(`/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`).trim()
    if (!cores.has(siblings)) cores.set(siblings, { cpu, siblings: numbers(siblings) })
  }
  return [...cores.values()]
}

/**
 * Four cores for the server, four for the clients and four for those of the quiet Group, none in two of them. `fewer`
 * takes what there is, as long as each part gets one.
 */
export function shareCores(cores, { fewer = false } = {}) {
  const each = fewer ? Math.min(4, Math.floor(cores.length / 3)) : 4
  if (!each || cores.length < 3 * each) throw new Missing(`a load run needs ${fewer ? 3 : 12} processor cores it may use, and here are ${cores.length}`)
  const [quiet, clients, server] = [0, 1, 2].map((n) => cores.slice(n * each, (n + 1) * each))
  return { server, clients, quiet }
}
export const cpuList = (cores) => cores.map(({ cpu }) => cpu).join(',')

export const hardOpenFiles = () => {
  const limit = /^Max open files\s+\S+\s+(\S+)/m.exec(text('/proc/self/limits'))[1]
  return limit === 'unlimited' ? Infinity : Number(limit)
}

export const inMemory = (folder) => statfsSync(folder).type === 0x01021994
export const computer = () => ({ processor: cpus()[0].model, processors: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30) })

/** What the kernel allows the process `pid`, a child of the bench: what was asked for has to have come true. */
export function allowed(pid) {
  return { cpus: numbers(/^Cpus_allowed_list:\s*(.+)$/m.exec(text(`/proc/${pid}/status`))[1]), addressBytes: Number(/^Max address space\s+(\S+)/m.exec(text(`/proc/${pid}/limits`))[1]) }
}

/** The kernel counts processor time in hundredths of a second. */
const TICKS = 100
const MiB = (kb) => Math.round(kb / 1024)

/** One reading of a child of the bench. */
function reading(pid) {
  const status = text(`/proc/${pid}/status`)
  if (!status.includes('VmRSS')) throw Object.assign(new Error('it has ended'), { code: 'ESRCH' })
  const field = (name) => Number(new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(status)[1])
  const [user, system] = text(`/proc/${pid}/stat`).split(') ').at(-1).split(' ').slice(11, 13).map(Number)
  return { seconds: (user + system) / TICKS, residentMiB: MiB(field('VmRSS')), residentPeakMiB: MiB(field('VmHWM')), addressPeakMiB: MiB(field('VmPeak')), threads: field('Threads'), openFiles: readdirSync(`/proc/${pid}/fd`).length }
}

/** How long each processor was busy so far, whoever with. */
function busySeconds() {
  return new Map([...text('/proc/stat').matchAll(/^cpu(\d+) (.+)$/gm)].map(([, cpu, counts]) => {
    const [user, nice, system, , , irq, softirq, steal] = counts.split(' ').map(Number)
    return [Number(cpu), (user + nice + system + irq + softirq + steal) / TICKS]
  }))
}

/** Reads every two seconds what the children in `pids` use, by name, and what is busy on the server's cores. */
export class Watch {
  constructor({ pids, server, every = 2000 }) {
    this.samples = []
    this.phase = 'connecting'
    const look = () => {
      try {
        const busy = busySeconds()
        const on = (list) => list.reduce((sum, cpu) => sum + busy.get(cpu), 0)
        this.samples.push({
          at: performance.now() / 1000, phase: this.phase, load: loadavg()[0],
          ...Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, reading(pid)])),
          serverCores: on(server.map(({ cpu }) => cpu)), besideServerCores: on(server.flatMap(({ cpu, siblings }) => siblings.filter((one) => one !== cpu)))
        })
      } catch (error) {
        // One of them has ended. What was read before counts.
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
      }
    }
    look()
    this.timer = setInterval(look, every)
  }

  stop() {
    clearInterval(this.timer)
  }
}

/** The readings in short. `phase`: the part of the run whose processor use is given, as cores in use at a time. */
export function used(samples, phase) {
  const within = samples.filter((one) => one.phase === phase)
  const steps = within.slice(1).map((one, n) => [within[n], one])
  const cores = (value) => {
    const rates = steps.map(([a, b]) => (value(b) - value(a)) / (b.at - a.at))
    const [first, final] = [within[0], within.at(-1)]
    return rates.length ? { average: round((value(final) - value(first)) / (final.at - first.at)), highest: round(Math.max(...rates)) } : null
  }
  const program = (name) => ({
    cores: cores((one) => one[name].seconds),
    ...Object.fromEntries(['residentPeakMiB', 'addressPeakMiB', 'threads', 'openFiles'].map((field) => [field, Math.max(...samples.map((one) => one[name][field]))]))
  })
  return {
    server: { ...program('server'), residentAtStartMiB: within[0]?.server.residentMiB, residentAtEndMiB: within.at(-1)?.server.residentMiB },
    clients: program('clients'),
    /** Not the server's: other programs, and the kernel's own work there. */
    othersOnServerCores: cores((one) => one.serverCores - one.server.seconds),
    /** The other half of the same cores, which nobody was kept away from. */
    besideServerCores: cores((one) => one.besideServerCores),
    computerLoad: { lowest: round(Math.min(...samples.map(({ load }) => load))), highest: round(Math.max(...samples.map(({ load }) => load))) }
  }
}
const round = (n) => Math.round(n * 100) / 100
