import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectProjectIcon } from '../src/mms/data/projectIcon'
import { insideProject } from '../src/mms/data/projectIconManifests'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)])

let root: string

function put(path: string, content: string | Buffer): void {
  const file = join(root, path)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
}

const json = (value: unknown) => JSON.stringify(value)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-icon-manifest-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('icons a project declares', () => {
  it('never follows a declared path out of the project, by .. or by a link', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-icon-manifest-outside-'))
    try {
      writeFileSync(join(outside, 'icon.png'), PNG)
      symlinkSync(outside, join(root, 'linked'), 'junction')
      put('app.json', json({ expo: { icon: '../icon.png', web: { favicon: './linked/icon.png' } } }))
      put('index.html', `<link rel="icon" href="file://${outside}/icon.png"><link rel="icon" href="https://example.com/x.png">`)
      expect(await detectProjectIcon(root)).toBeNull()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('manifest parsing', () => {
  it('keeps every path inside the project', () => {
    expect(insideProject('web', './public/a.png')).toBe('web/public/a.png')
    expect(insideProject('web', '../../a.png')).toBeNull()
    expect(insideProject('', '/a.png')).toBe('a.png')
  })
})
