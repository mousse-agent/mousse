import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function sourcesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return sourcesUnder(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

describe('the Electron main process and folders', () => {
  it('never reads, writes or runs Git in a folder itself: the daemon does, for a thread or a project', () => {
    const offenders = sourcesUnder(fileURLToPath(new URL('../src/main', import.meta.url)))
      .filter((path) => /mms[\\/]files[\\/]FileService|mms[\\/]git[\\/]GitService|\bfileService\b|\bgitService\b/.test(readFileSync(path, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('sends the daemon a thread or a project, never a folder, for every files and Git read', () => {
    const source = readFileSync(new URL('../src/main/ipc/registerGuiIpc.ts', import.meta.url), 'utf8')
    for (const channel of ['fs:listDir', 'fs:readFile', 'fs:readAsset', 'fs:writeFile', 'app:getFilesRoot', 'git:status', 'git:log', 'git:branches', 'git:diffStats', 'git:lastCommitMessage']) {
      expect(source, channel).toContain(`'${channel}'`)
    }
    expect(source).not.toMatch(/resolveFilesRoot|resolveGitCwd|homedir/)
  })
})
