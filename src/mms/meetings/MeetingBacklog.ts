import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { joinOwnedPath } from '../profiles/pathSafety'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { MeetingWireChunk } from './types'

const DIRECTORY = 'meeting-audio'

/** Temporary, profile-local chunks. Only the renderer's head and tail indexes are needed. */
export class MeetingBacklog {
  constructor(private readonly profileHome: string) {}

  append(id: string, index: number, chunk: MeetingWireChunk): void {
    const path = this.chunkPath(id, index)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify(chunk), { flag: 'wx', mode: 0o600 })
  }

  read(id: string, index: number): MeetingWireChunk {
    return JSON.parse(readFileSync(this.chunkPath(id, index), 'utf8')) as MeetingWireChunk
  }

  remove(id: string, index: number): void {
    rmSync(this.chunkPath(id, index), { force: true })
  }

  complete(id: string): void {
    try {
      rmdirSync(joinOwnedPath(this.profileHome, DIRECTORY, id))
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT') return
      if (code === 'ENOTEMPTY') throw new DomainRpcError('invalid_state', 'This meeting still has audio to transcribe.')
      throw error
    }
  }

  discard(id: string): void {
    rmSync(joinOwnedPath(this.profileHome, DIRECTORY, id), { recursive: true, force: true, maxRetries: 2 })
  }

  recover(): void {
    rmSync(joinOwnedPath(this.profileHome, DIRECTORY), { recursive: true, force: true, maxRetries: 2 })
  }

  private chunkPath(id: string, index: number): string {
    return joinOwnedPath(this.profileHome, DIRECTORY, id, index + '.pcm.json')
  }
}
