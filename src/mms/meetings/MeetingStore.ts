import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, atomicWriteJsonSync, fsyncDirectorySync } from '../data/AtomicFs'
import { DomainRpcError } from '../protocol/domainRegistry'
import { isMeetingId, type MeetingDetail, type MeetingRecord, type MeetingSegment, type MeetingSource } from './types'

/** Owned by one daemon profile. Each operation runs synchronously, so appends and state changes cannot interleave. */
export class MeetingStore {
  private readonly directory: string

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
    // Publish the record last, once its transcript is ready to receive segments.
    atomicWriteFileSync(this.transcriptPath(record.id), '', { mode: 0o600 })
    return this.save(record)
  }

  append(id: string, segment: MeetingSegment): void {
    const { state, sources } = this.read(id)
    if (state === 'done' || state === 'interrupted')
      throw new DomainRpcError('invalid_state', 'This meeting no longer accepts transcript segments.')
    if (!sources.includes(segment.source === 'You' ? 'microphone' : 'computerAudio'))
      throw new DomainRpcError('invalid_params', 'This source was not recorded for the meeting.')

    // A paused recorder can still be transcribing audio captured before Pause.
    const fd = openSync(this.transcriptPath(id), 'r+')
    try {
      const length = fstatSync(fd).size
      if (length > 0) {
        const last = Buffer.alloc(1)
        readSync(fd, last, 0, 1, length - 1)
        if (last[0] !== 0x0a) throw new Error('The transcript has an incomplete segment.')
      }
      try {
        const line = Buffer.from(JSON.stringify(segment) + '\n')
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

  /** Seal the transcript. The notes thread can be made from the sealed record and transcript. */
  finish(id: string): MeetingRecord {
    const record = this.read(id)
    if (record.state === 'done') return record
    return this.save({ ...record, state: 'done', finishedAt: new Date().toISOString() })
  }

  get(id: string): MeetingDetail {
    const record = this.read(id)
    const lines = readFileSync(this.transcriptPath(id), 'utf8').split('\n')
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
      if (isMeetingId(id)) records.push(this.read(id))
    }
    return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))
  }

  private read(id: string): MeetingRecord {
    if (!isMeetingId(id)) throw new DomainRpcError('invalid_params', 'Invalid meeting id.')
    try {
      return JSON.parse(readFileSync(this.recordPath(id), 'utf8')) as MeetingRecord
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DomainRpcError('not_found', 'No such meeting.')
      throw error
    }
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
