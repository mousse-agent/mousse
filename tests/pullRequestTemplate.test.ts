import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readPullRequestTemplate } from '../src/mms/git/pullRequestTemplate'

describe('pull request template', () => {
  let root: string

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mousse-pr-template-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  describe('a linked folder', () => {
    let outside: string

    /** A junction on Windows (no special rights needed), a symlink elsewhere. */
    const linkFolder = (target: string, path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      symlinkSync(target, join(root, path), 'junction')
    }

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), 'mousse-pr-template-outside-'))
    })
    afterEach(() => {
      rmSync(outside, { recursive: true, force: true })
    })

    it('is not followed out of the repository for .github/ or docs/', async () => {
      writeFileSync(join(outside, 'pull_request_template.md'), 'OUTSIDE PRIVATE CONTENT')
      linkFolder(outside, '.github')
      expect(await readPullRequestTemplate(root)).toBeNull()
      linkFolder(outside, 'docs')
      expect(await readPullRequestTemplate(root)).toBeNull()
    })

    it('is not followed out of the repository for a PULL_REQUEST_TEMPLATE/ folder', async () => {
      writeFileSync(join(outside, 'one.md'), 'OUTSIDE PRIVATE CONTENT')
      linkFolder(outside, '.github/PULL_REQUEST_TEMPLATE')
      expect(await readPullRequestTemplate(root)).toBeNull()
    })

    it('skips the escaping link and still finds a real template further down the list', async () => {
      writeFileSync(join(outside, 'pull_request_template.md'), 'OUTSIDE PRIVATE CONTENT')
      linkFolder(outside, '.github')
      write('docs/pull_request_template.md', 'inside')
      expect(await readPullRequestTemplate(root)).toBe('inside')
    })
  })

  it('does not follow a link out of the repository', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-pr-template-outside-'))
    try {
      writeFileSync(join(outside, 'secret.md'), 'secret')
      mkdirSync(join(root, '.github'))
      try {
        symlinkSync(join(outside, 'secret.md'), join(root, '.github', 'pull_request_template.md'))
      } catch {
        // Creating links needs a privilege on some systems; nothing to check there.
        return
      }
      expect(await readPullRequestTemplate(root)).toBeNull()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
