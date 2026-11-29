import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, atomicWriteJsonSync, fsyncDirectorySync } from '../data/AtomicFs'
import { logWarn } from '../log/diag'
import { DomainRpcError } from '../protocol/domainRegistry'
import { isMeetingId, MEETING_SOURCES, MEETING_STATES, type MeetingDetail, type MeetingRecord, type MeetingSegment, type MeetingSource } from './types'

function isMeetingRecord(value: unknown, id: string): value is MeetingRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as MeetingRecord
  return record.id === id && MEETING_STATES.includes(record.state) &&
    typeof record.startedAt === 'string' && Number.isFinite(Date.parse(record.startedAt)) &&
    (record.finishedAt === undefined ||
      (typeof record.finishedAt === 'string' && Number.isFinite(Date.parse(record.finishedAt)))) &&
    (record.notesThreadId === undefined || typeof record.notesThreadId === 'string') &&
    Array.isArray(record.sources) && record.sources.length > 0 &&
    record.sources.every(source => MEETING_SOURCES.includes(source)) &&
    new Set(record.sources).size === record.sources.length
}

/** Owned by one daemon profile. Record changes are synchronous, so appends and state changes cannot interleave. */
export class MeetingStore {
  private readonly directory: string
  private readonly finishingNotes = new Map<string, Promise<MeetingRecord>>()

  constructor(private readonly profileHome: string) {
    this.directory = join(profileHome, 'meetings')
  }

  recover(): void {
    for (const record of this.list()) {
      if (record.state !== 'done' && record.state !== 'interrupted')
        this.save({ ...record, state: 'interrupted' })
    }
  }

  start(sources: MeetingSource[]): MeetingRecord {
    const record: MeetingRecord = {
      id: randomUUID(), sources, state: 'recording', startedAt: new Date().toISOString()
    }
    if (mkdirSync(this.directory, { recursive: true, mode: 0o700 }) !== undefined)
      fsyncDirectorySync(this.profileHome)
    return this.save(record)
  }

  append(id: string, segment: MeetingSegment): void {
    const { state, sources } = this.read(id)
    if (state === 'done' || state === 'interrupted')
      throw new DomainRpcError('invalid_state', 'This meeting no longer accepts transcript segments.')
    if (!sources.includes(segment.source === 'You' ? 'microphone' : 'computerAudio'))
      throw new DomainRpcError('invalid_params', 'This source was not recorded for the meeting.')

    // A paused recorder can still be transcribing audio captured before Pause.
    const path = this.transcriptPath(id)
    const line = Buffer.from(JSON.stringify(segment) + '\n')
    let fd: number
    try {
      fd = openSync(path, 'r+')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // The first segment publishes the file atomically, after its meeting record already exists.
      atomicWriteFileSync(path, line, { mode: 0o600 })
      return
    }
    try {
      const length = fstatSync(fd).size
      if (length > 0) {
        const last = Buffer.alloc(1)
        readSync(fd, last, 0, 1, length - 1)
        if (last[0] !== 0x0a) throw new Error('The transcript has an incomplete segment.')
      }
      try {
        if (writeSync(fd, line, 0, line.length, length) !== line.length)
          throw new Error('Could not write the complete transcript segment.')
        fsyncSync(fd)
      } catch (error) {
        try {
          ftruncateSync(fd, length)
          fsyncSync(fd)
        } catch { /* Preserve the original error. Reading ignores any unfinished line. */ }
        throw error
      }
    } finally {
      closeSync(fd)
    }
  }

  pause(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'paused') return record
    if (record.state !== 'recording')
      throw new DomainRpcError('invalid_state', 'Only a recording meeting can be paused.')
    return this.save({ ...record, state: 'paused' })
  }

  resume(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'recording') return record
    if (record.state !== 'paused')
      throw new DomainRpcError('invalid_state', 'Only a paused meeting can be resumed.')
    return this.save({ ...record, state: 'recording' })
  }

  transcribe(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'transcribing') return record
    if (record.state !== 'recording' && record.state !== 'paused')
      throw new DomainRpcError('invalid_state', 'Only an active meeting can start draining its audio.')
    return this.save({ ...record, state: 'transcribing' })
  }

  interrupt(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'done' || record.state === 'interrupted') return record
    return this.save({ ...record, state: 'interrupted' })
  }

  /** Seal the transcript. The notes thread can be made from the sealed record and transcript. */
  finish(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'done') return record
    return this.save({ ...record, state: 'done', finishedAt: new Date().toISOString() })
  }

  async finishWithNotes(id: string, makeNotes: (record: MeetingRecord) => Promise<string>): Promise<MeetingRecord> {
    const pending = this.finishingNotes.get(id)
    if (pending) return pending
    const record = this.finish(id)
    if (record.notesThreadId) return record
    const finish = makeNotes(record).then(notesThreadId => this.save({ ...record, notesThreadId }))
    this.finishingNotes.set(id, finish)
    try {
      return await finish
    } finally {
      this.finishingNotes.delete(id)
    }
  }

  get(id: string): MeetingDetail {
    const record = this.read(id)
    let transcript: string
    try {
      transcript = readFileSync(this.transcriptPath(id), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...record, segments: [] }
      throw error
    }
    const lines = transcript.split('\n')
    // A crash may leave an incomplete last line. Every acknowledged segment ends in a synced newline.
    lines.pop()
    return { ...record, segments: lines.map(line => JSON.parse(line) as MeetingSegment) }
  }

  list(): MeetingRecord[] {
    let files: Dirent[]
    try {
      files = readdirSync(this.directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const records: MeetingRecord[] = []
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      const id = file.name.slice(0, -5)
      if (!isMeetingId(id)) continue
      try {
        records.push(this.read(id))
      } catch {
        // Parse errors can contain file contents. Log only the name of the record to inspect.
        logWarn('MeetingStore', 'Could not read meeting record ' + file.name)
      }
    }
    return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))
  }

  private read(id: string): MeetingRecord {
    if (!isMeetingId(id)) throw new DomainRpcError('invalid_params', 'Invalid meeting id.')
    let metadata: string
    try {
      metadata = readFileSync(this.recordPath(id), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DomainRpcError('not_found', 'No such meeting.')
      throw error
    }
    let value: unknown
    try { value = JSON.parse(metadata) } catch { /* Report a generic error for unreadable metadata. */ }
    if (!isMeetingRecord(value, id)) throw new DomainRpcError('invalid_state', 'This meeting record could not be read.')
    return value
  }

  private save(record: MeetingRecord): MeetingRecord {
    atomicWriteJsonSync(this.recordPath(record.id), record, { mode: 0o600 })
    return record
  }

  private recordPath(id: string): string {
    return join(this.directory, id + '.json')
  }

  private transcriptPath(id: string): string {
    return join(this.directory, id + '.jsonl')
  }
}
