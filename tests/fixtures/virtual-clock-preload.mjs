// Test-only shared clock for real owner and CLI processes, loaded with --import.
// The file named by MOUSSE_QA_VIRTUAL_CLOCK holds a forward offset in milliseconds.
// Every process that reads it moves wall time (Date.now) and monotonic time
// (performance.now) by the same amount, so peers keep agreeing on clock offsets
// while elapsed-time rules (presence age, receipt expiry) see the time pass.
// A short-lived process reads the offset once. A long-lived owner started with
// MOUSSE_QA_VIRTUAL_CLOCK_WATCH=1 keeps watching it and acknowledges each offset
// it applies in `<file>.<pid>`.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

const file = process.env.MOUSSE_QA_VIRTUAL_CLOCK
if (file) {
  const wall = Date.now.bind(Date),
    monotonic = performance.now.bind(performance),
    watch = process.env.MOUSSE_QA_VIRTUAL_CLOCK_WATCH === '1'
  let offset = 0,
    acknowledged = false
  const load = () => {
    let next
    try {
      next = Number(readFileSync(file, 'utf8'))
    } catch {
      return
    }
    if (!Number.isSafeInteger(next) || next < offset || (acknowledged && next === offset)) return
    offset = next
    if (!watch) return
    acknowledged = true
    writeFileSync(`${file}.${process.pid}.tmp`, String(offset))
    renameSync(`${file}.${process.pid}.tmp`, `${file}.${process.pid}`)
  }
  load()
  Date.now = () => wall() + offset
  performance.now = () => monotonic() + offset
  if (watch) setInterval(load, 20).unref()
}
