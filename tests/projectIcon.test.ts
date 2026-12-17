import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectProjectIcon, PROJECT_ICON_DETECTOR_VERSION, projectIconFor } from '../src/mms/data/projectIcon'
import type { Project } from '../src/shared/types'

const SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)])
const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(16)])

let root: string

function put(path: string, content: string | Buffer): void {
  const file = join(root, path)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-project-icon-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('project icon detection', () => {
  it('never shows a file outside the project that a link in it points to', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-icon-outside-'))
    try {
      writeFileSync(join(outside, 'favicon.svg'), SVG)
      // A junction needs no rights on Windows; elsewhere it is an ordinary folder link.
      symlinkSync(outside, join(root, 'public'), 'junction')
      put('assets/real/favicon.svg', SVG)
      symlinkSync(join(root, 'assets', 'real'), join(root, 'static'), 'junction')
      expect((await detectProjectIcon(root))?.path).toBe('static/favicon.svg')
      const recorded: Project = { id: 'p1', name: 'p', path: root, createdAt: '', order: 0, detectedIconPath: 'public/favicon.svg', iconDetectedAt: new Date().toISOString(), iconDetector: PROJECT_ICON_DETECTOR_VERSION }
      expect(await projectIconFor(recorded, { recordDetectedIcon: () => undefined })).toMatchObject({ path: 'static/favicon.svg' })
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
