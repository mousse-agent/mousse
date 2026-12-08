import { createHash } from 'node:crypto'

/**
 * The SHA-256 of `value` as JSON, with the one text that names the computer's platform made the same everywhere:
 * watch_start's shell (`cmd on Windows` there, `sh` elsewhere). A golden digest of a bot's prompt then holds on every
 * platform.
 */
export function platformNeutralDigest(value: unknown): string {
  const text = JSON.stringify(value).replaceAll('a shell (cmd on Windows)', 'a shell (sh)')
  return createHash('sha256').update(text).digest('hex')
}
