/**
 * What a background command's output file says: how the command ended, and its last output. Input: the file as Claude Code
 * 2.1.357 leaves it (recorded endings) x its size x what is at the path.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readCommandOutput } from '../src/mms/harness/commandOutput'
import { ACTIVITY_OUTPUT_CAP_BYTES } from '../src/shared/agentActivity'

describe('readCommandOutput', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mousse-command-output-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const read = (content: string) => {
    const file = join(dir, 'task.output')
    writeFileSync(file, content)
    return readCommandOutput(file)
  }

  it.each([
    ['succeeded', 'line 1\nline 2\n\n[exited with code 0]\n', 'line 1\nline 2\n', { exitCode: 0 }],
    ['failed', 'boom\n\n[exited with code 137]\n', 'boom\n', { exitCode: 137 }],
    ['printed nothing', '\n[exited with code 3]\n', '', { exitCode: 3 }],
    ['was stopped', 'line 1\n\n[killed]\n', 'line 1\n', { killed: true }],
    ['still runs', 'line 1\nline 2\n', 'line 1\nline 2\n', undefined],
    ['has printed nothing yet', '', '', undefined],
    ['only printed such a line earlier', '[exited with code 0]\nmore\n', '[exited with code 0]\nmore\n', undefined],
    ['printed such a line, then failed', '[exited with code 0]\n\n[exited with code 9]\n', '[exited with code 0]\n', { exitCode: 9 }]
  ])('a command that %s', (_name, content, text, end) => {
    const output = read(content)
    expect(output?.text).toBe(text)
    expect(output?.end).toEqual(end)
    expect(output).toMatchObject({ truncated: false, bytes: Buffer.byteLength(text) })
  })

  it('keeps the end of a long output, with its exit code and its full size', () => {
    const lines = Array.from({ length: 40_000 }, (_, index) => `line ${index}\n`).join('')
    const output = read(`${lines}\n[exited with code 1]\n`)!
    expect(output.end).toEqual({ exitCode: 1 })
    expect(output.truncated).toBe(true)
    expect(output.bytes).toBe(lines.length)
    expect(output.text.endsWith('line 39999\n')).toBe(true)
    expect(Buffer.byteLength(output.text)).toBeLessThanOrEqual(ACTIVITY_OUTPUT_CAP_BYTES)
  })

  it('reads only a regular file: nothing for a missing one or a folder, and a pipe does not hold it up', () => {
    mkdirSync(join(dir, 'folder'))
    expect(readCommandOutput(join(dir, 'missing'))).toBeUndefined()
    expect(readCommandOutput(join(dir, 'folder'))).toBeUndefined()
    if (process.platform === 'win32') return
    execFileSync('mkfifo', [join(dir, 'pipe')])
    expect(readCommandOutput(join(dir, 'pipe'))).toBeUndefined()
  })
})
