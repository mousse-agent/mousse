/**
 * A thread's records read from outside its store (agents, subagent sessions, messages that embed artifacts), wherever
 * the thread keeps them: its JSON files, or `thread.db`. A record kept in the database is named
 * `<folder>/thread.db#<file name>`.
 */
import { existsSync, lstatSync, readFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { sharedThreadDbClient } from './threadDb/threadDbClient'
import { THREAD_DB_FILE } from './threadDb/threadDbEngine'

const SEPARATOR = '#'

/** Strings that mark a transcript row as embedding an artifact. */
const ARTIFACT_MARKERS = ['"sha256"', '"artifactId"', '"artifactRef"', '"blobId"']

const DURABLE_SESSION_RECORD = 'mousse-agent-sessions.json'

function split(path: string): { location: string; name: string } | undefined {
  const index = path.lastIndexOf(`${THREAD_DB_FILE}${SEPARATOR}`)
  if (index < 0) return undefined
  return { location: dirname(path.slice(0, index + THREAD_DB_FILE.length)), name: path.slice(index + THREAD_DB_FILE.length + 1) }
}

function assertStandaloneRecordSupported(path: string): void {
  if (basename(path) === DURABLE_SESSION_RECORD) throw new Error(`Unsupported standalone session record: ${path}`)
}

/**
 * Reads a record: the raw text its evidence digest is taken from, and the parsed value. `undefined` when there is no
 * such record. Database records are read by the write worker and its connection is closed again.
 */
export function readThreadRecordSync(path: string): { raw: string; data: unknown } | undefined {
  const parts = split(path)
  if (!parts) {
    assertStandaloneRecordSupported(path)
    if (!existsSync(path)) return undefined
    const raw = readFileSync(path, 'utf8')
    return { raw, data: JSON.parse(raw) as unknown }
  }
  const stat = lstatSync(join(parts.location, THREAD_DB_FILE))
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Thread database is not a regular file')
  const data = sharedThreadDbClient().callSync('readRecord', parts.location, parts.name, parts.name === 'messages.json' ? ARTIFACT_MARKERS : [])
  if (data === undefined) return undefined
  return { raw: JSON.stringify(data), data }
}
