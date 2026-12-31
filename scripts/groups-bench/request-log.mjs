// Stands in the place of the desktop app's Groups client, passes everything on to the real one and back, and notes each
// request and its answer: when, which and how large. Never what is in them.
//
//   node request-log.mjs <the real client> <the file for the notes> [its arguments]
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const [client, file, ...args] = process.argv.slice(2)
const real = spawn(client, args, { stdio: ['pipe', 'pipe', 'inherit'] })
const note = (row) => appendFileSync(file, JSON.stringify({ at: Date.now(), ...row }) + '\n')

/** Calls `heard` with each message of one direction: its length in four bytes, one byte for its kind, then JSON. */
function messages(heard) {
  let held = Buffer.alloc(0)
  return (data) => {
    held = Buffer.concat([held, data])
    while (held.length >= 4 && held.length >= 4 + held.readUInt32BE()) {
      const end = 4 + held.readUInt32BE()
      heard(JSON.parse(held.subarray(5, end).toString()), end)
      held = held.subarray(end)
    }
  }
}
// One in parts counts from its first part, and its answer from the last.
const asked = messages(({ id, op, input, n }) => n || note({ id, op, channelId: input?.channelId }))
const answered = messages(({ re, ev, reason, error, more }, size) => more || note(ev ? { ev, reason } : { re, error, size }))

process.stdin.on('data', (data) => (asked(data), real.stdin.write(data)))
process.stdin.on('end', () => real.stdin.end())
real.stdin.on('error', () => {})
real.stdout.on('data', (data) => (process.stdout.write(data), answered(data)))
process.stdout.on('error', () => {})
real.on('exit', (code) => process.exit(code ?? 1))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => real.kill(signal))
