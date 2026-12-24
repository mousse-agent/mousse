import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { ACTIVITY_OUTPUT_CAP_BYTES, capTail } from '../../shared/agentActivity'

/** How a background command's output file says the command ended. */
export type CommandEnd = { exitCode: number } | { killed: true }

export interface CommandOutput {
  /** The last output, without the line that says how it ended. */
  text: string
  truncated: boolean
  /** Size of the whole output. */
  bytes: number
  /** Absent while the file does not say the command ended. */
  end?: CommandEnd
}

/** The line Claude Code writes last, once the command's process is gone (measured on 2.1.357; not a documented format). */
const END_LINE = /\n?\[(?:exited with code (\d{1,10})|(killed))\]\n?$/
/** More than the longest end line, so cutting it off never costs output. */
const END_LINE_ROOM = 64

/**
 * Reads the end of the file a provider writes a background command's output to. The file is the proof of how the command
 * ended: it holds the whole output and, last, the exit code, also when the provider's own notice of the end was lost.
 * Undefined when no file is named, there is no such file, or it is not a regular one (never followed into a pipe or a device).
 */
export function readCommandOutput(path: string | undefined): CommandOutput | undefined {
  if (path === undefined) return undefined
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile()) return undefined
    const length = Math.min(stat.size, ACTIVITY_OUTPUT_CAP_BYTES + END_LINE_ROOM)
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, stat.size - length + read)
      if (count === 0) break
      read += count
    }
    const raw = buffer.subarray(0, read).toString('utf8')
    const match = END_LINE.exec(raw)
    const body = match ? raw.slice(0, match.index) : raw
    const tail = capTail(body, ACTIVITY_OUTPUT_CAP_BYTES)
    const before = stat.size - length
    return {
      text: tail.text,
      truncated: tail.truncated || before > 0,
      bytes: before + Buffer.byteLength(body),
      ...(match ? { end: match[1] !== undefined ? { exitCode: Number(match[1]) } : { killed: true as const } } : {})
    }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
