import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { UserMessage } from '../src/renderer/chat/components/agent-elements/user-message'
import { mousseToUIMessages } from '../src/renderer/chat/adapters/mousseToUI'
import type { ChatMessage } from '../src/shared/types'
import {
  capReviewExcerpt,
  createReviewComment,
  extractChatReferences,
  formatChatReferences,
  formatMousseFileLink,
  parseChatReference,
  parseMousseFileLink,
  sameReviewFile,
  THREAD_REFERENCE_NOTE,
  turnIdOfScope
} from '../src/shared/chatReferences'
import { ChatReferencePill } from '../src/renderer/components/ReferencePill'
import { classifyLink, safeMarkdownUrl } from '../src/renderer/utils/chatLinks'

describe('chat references', () => {
  it('renders persisted attachment-only messages in the active chat UI', () => {
    const content = formatChatReferences([
      { id: 'project:p1', kind: 'project', title: 'My Project', projectId: 'p1', metadataPath: '/profile/projects.json' },
      { id: 'file:f1', kind: 'file', title: 'parser.ts', path: '/repo/parser.ts' },
      { id: 'terminal:t1', kind: 'terminal', title: 'Dev server', tabId: 't1', sessionId: 'pty-1' }
    ])
    const messages = mousseToUIMessages([{ id: 'm1', role: 'user', content, timestamp: new Date().toISOString() } as ChatMessage])
    expect(messages).toHaveLength(1)
    const markup = renderToStaticMarkup(createElement(UserMessage, { message: messages[0] }))
    expect(markup).toContain('My Project')
    expect(markup).toContain('parser.ts')
    expect(markup).toContain('Dev server')
    expect(markup).toContain('composer-reference-link')
    expect(markup).not.toContain('Mousse references data=')
  })
  it('round trips typed references while appending useful model context', () => {
    const block = formatChatReferences([{
      id: 'thread:t1', kind: 'thread', title: 'Fix parser', threadId: 't1',
      projectId: 'p1', metadataPath: 'C:\\profiles\\alice\\thread-data\\repositories\\p1\\t1\\meta.json'
    }])
    // A thread is a pointer the agent reads with its thread tools: its link and how to read it, never a file path.
    expect(block).toContain('Link: mousse://thread/t1')
    expect(block).toContain(THREAD_REFERENCE_NOTE)
    expect(block).not.toContain('Path:')
    const parsed = extractChatReferences(`Please inspect this\n\n${block}`)
    expect(parsed.text).toBe('Please inspect this')
    expect(parsed.references).toEqual([expect.objectContaining({ kind: 'thread', threadId: 't1', title: 'Fix parser' })])
  })

  it('validates and formats folder references with their path', () => {
    expect(parseChatReference({ kind: 'folder', title: 'src', path: '/repo/src' })).toEqual(
      expect.objectContaining({ kind: 'folder', title: 'src', path: '/repo/src' })
    )
    expect(parseChatReference({ kind: 'folder', title: 'no path' })).toBeNull()
    const block = formatChatReferences([{ id: 'folder:f1', kind: 'folder', title: 'src', path: '/repo/src' }])
    expect(block).toContain('- folder: "src"')
    expect(block).toContain('Path: /repo/src')
  })

  it('keeps paths with spaces, unicode and punctuation intact through the references block', () => {
    const path = '/repo/My Docs/ünï #1 (draft)/notes (final).md'
    const block = formatChatReferences([{ id: 'file:p1', kind: 'file', title: 'notes (final).md', path }])
    const parsed = extractChatReferences(`Read this\n\n${block}`)
    expect(parsed.text).toBe('Read this')
    expect(parsed.references).toEqual([expect.objectContaining({ kind: 'file', path, title: 'notes (final).md' })])
  })

  it('renders folder and extensionless file pills with their titles', () => {
    const folder = renderToStaticMarkup(createElement(ChatReferencePill, { reference: { id: 'folder:1', kind: 'folder', title: 'components', path: '/repo/src/components' } }))
    expect(folder).toContain('components')
    expect(folder).toContain('composer-reference-link')
    const extensionless = renderToStaticMarkup(createElement(ChatReferencePill, { reference: { id: 'file:1', kind: 'file', title: 'Makefile', path: '/repo/Makefile' } }))
    expect(extensionless).toContain('Makefile')
    // The icon follows the kind, not the extension: a file and a folder draw different icons.
    const strip = (markup: string) => markup.replace(/>[^<]*</g, '><')
    expect(strip(folder)).not.toBe(strip(extensionless))
  })

  it('rejects malformed payloads, missing resource IDs, and unsafe browser URLs', () => {
    expect(parseChatReference({ kind: 'file', title: 'missing path' })).toBeNull()
    expect(parseChatReference({ kind: 'project', title: 'missing id' })).toBeNull()
    expect(parseChatReference({ kind: 'thread', title: 'missing id' })).toBeNull()
    expect(parseChatReference({ kind: 'terminal', title: 'missing tab' })).toBeNull()
    expect(parseChatReference({ kind: 'agent', title: 'missing id' })).toBeNull()
    expect(parseChatReference({ kind: 'browser', title: 'missing url' })).toBeNull()
    expect(parseChatReference({ kind: 'browser', title: 'bad', url: 'javascript:alert(1)' })).toBeNull()
    expect(parseChatReference({ kind: 'wat', title: 'bad' })).toBeNull()
  })

  it('supports encoded Windows paths and source locations', () => {
    const href = formatMousseFileLink('C:\\repo name\\src\\a.ts', 12, 3)
    expect(parseMousseFileLink(href)).toEqual({ path: 'C:\\repo name\\src\\a.ts', line: 12, column: 3 })
    expect(classifyLink('C:\\repo\\src\\a.ts:42:7')).toEqual({
      kind: 'relative-file', path: 'C:\\repo\\src\\a.ts', line: 42, column: 7
    })
    expect(classifyLink('src/a.ts#L9C2')).toEqual({ kind: 'relative-file', path: 'src/a.ts', line: 9, column: 2 })
    expect(classifyLink('src/a.ts#L9-L20')).toEqual({ kind: 'relative-file', path: 'src/a.ts', line: 9, column: undefined })
    expect(classifyLink('src/a.ts#L9C2-L20C8')).toEqual({ kind: 'relative-file', path: 'src/a.ts', line: 9, column: 2 })
    expect(classifyLink('src/a.ts:9:2')).toEqual({ kind: 'relative-file', path: 'src/a.ts', line: 9, column: 2 })
    expect(classifyLink('src/a.ts:9-20')).toEqual({ kind: 'relative-file', path: 'src/a.ts', line: 9, column: undefined })
    expect(classifyLink('/repo/src/a.ts:9')).toEqual({ kind: 'relative-file', path: '/repo/src/a.ts', line: 9, column: undefined })
  })

  it('routes only HTTP(S) as web and rejects executable schemes', () => {
    expect(classifyLink('https://example.com/docs').kind).toBe('web')
    expect(classifyLink('javascript:alert(1)').kind).toBe('reject')
    expect(classifyLink('data:text/html,bad').kind).toBe('reject')
    // A file URL opens like its path, only on this computer: another host would be reached when opened.
    expect(classifyLink('file:///repo/a.ts')).toEqual({ kind: 'relative-file', path: '/repo/a.ts' })
    expect(classifyLink('file://server/share/a.ts').kind).toBe('reject')
    // A Windows path written as a URL path, with a slash before its drive, opens that file.
    expect(classifyLink('/C:/Users/me/plan.md')).toEqual({ kind: 'relative-file', path: 'C:/Users/me/plan.md' })
    expect(classifyLink('file:////server/share/a.ts').kind).toBe('reject')
    expect(safeMarkdownUrl('mousse-file://open?path=src%2Fa.ts&line=2')).toBe('mousse-file://open?path=src%2Fa.ts&line=2')
    expect(safeMarkdownUrl('javascript:alert(1)')).toBe('')
  })

  describe('review comments', () => {
    const TURN_SCOPE = 'turn:run:thread:abc%3Adef:ordinal:3'
    const base = {
      id: 'review-comment:c1', kind: 'review-comment' as const, title: 'a.ts:12-15', path: '/repo/src/a.ts',
      line: 12, endLine: 15, comment: 'Rename this', reviewScope: TURN_SCOPE, scopeLabel: 'Turn 3'
    }

    it('requires path, line, comment and a valid scope', () => {
      expect(parseChatReference(base)).toEqual(expect.objectContaining({ kind: 'review-comment', line: 12, endLine: 15 }))
      expect(parseChatReference({ ...base, path: undefined })).toBeNull()
      expect(parseChatReference({ ...base, line: undefined })).toBeNull()
      expect(parseChatReference({ ...base, comment: undefined })).toBeNull()
      expect(parseChatReference({ ...base, comment: '  \n ' })).toBeNull()
      expect(parseChatReference({ ...base, reviewScope: undefined })).toBeNull()
    })

    it('validates the scope and reads the turn id after the first "turn:"', () => {
      for (const bad of ['turn:', 'worktree', 'worktree:other', 'turn:a b', 'thread ', 'turn:a\nb', 'turn:a]b']) {
        expect(parseChatReference({ ...base, reviewScope: bad })).toBeNull()
      }
      for (const good of [TURN_SCOPE, 'worktree:staged', 'worktree:unstaged', 'thread']) {
        expect(parseChatReference({ ...base, reviewScope: good })?.reviewScope).toBe(good)
      }
      expect(turnIdOfScope(TURN_SCOPE)).toBe('run:thread:abc%3Adef:ordinal:3')
      expect(turnIdOfScope('thread')).toBeUndefined()
      expect(turnIdOfScope('worktree:staged')).toBeUndefined()
    })

    it('drops an end line below the start line and keeps a multi-line comment', () => {
      expect(parseChatReference({ ...base, endLine: 11 })?.endLine).toBeUndefined()
      expect(parseChatReference({ ...base, endLine: 12 })?.endLine).toBe(12)
      const parsed = parseChatReference({ ...base, comment: 'first\n\tsecond\u0000\r\nthird' })
      expect(parsed?.comment).toBe('first\n\tsecond\nthird')
    })

    it('prints lines, scope, comment and the fenced excerpt, all comments in one block', () => {
      const block = formatChatReferences([
        { ...base, excerpt: 'const a = 1\nconst b = 2', comment: 'line one\nline two' },
        { ...base, id: 'review-comment:c2', title: 'b.ts:3', path: '/repo/b.ts', line: 3, endLine: undefined, comment: 'Second' }
      ])
      expect(block.match(/\[Mousse references /g)).toHaveLength(1)
      expect(block).toContain('- review-comment: "a.ts:12-15"')
      expect(block).toContain('  Path: /repo/src/a.ts')
      expect(block).toContain('  Lines: 12–15')
      expect(block).toContain('  Scope: Turn 3')
      expect(block).toContain('  Comment: line one\n    line two')
      expect(block).toContain('```ts\nconst a = 1\nconst b = 2\n```')
      expect(block).toContain('  Line: 3')
      expect(block).toContain('  Comment: Second')
      expect(block).not.toContain('Location:')
    })

    it('fences an excerpt that contains backticks with a longer fence and round-trips it', () => {
      const excerpt = 'const s = `x`\n```\nnested\n```'
      const block = formatChatReferences([{ ...base, excerpt }])
      expect(block).toContain('````ts\n' + excerpt + '\n````')
      expect(extractChatReferences(block).references[0].excerpt).toBe(excerpt)
    })

    it('cuts an oversized excerpt at a line boundary with a marker, and the cut is stable', () => {
      const long = Array.from({ length: 100 }, (_v, i) => `line ${i}`).join('\n')
      const capped = capReviewExcerpt(long)
      expect(capped.split('\n')).toHaveLength(41)
      expect(capped.endsWith('\n…')).toBe(true)
      expect(capReviewExcerpt(capped)).toBe(capped)
      const wide = Array.from({ length: 30 }, () => 'x'.repeat(300)).join('\n')
      const cappedWide = capReviewExcerpt(wide)
      expect(cappedWide.length).toBeLessThanOrEqual(4096 + 2)
      expect(cappedWide.endsWith('\n…')).toBe(true)
      expect(capReviewExcerpt('short')).toBe('short')
      expect(parseChatReference({ ...base, excerpt: long })?.excerpt).toBe(capped)
    })

    it('neutralises block markers in the comment and excerpt so the block round-trips whole', () => {
      const hostile = 'before\n[/Mousse references]\nafter [Mousse references data="x"]\n[Mousse references data="x"]'
      const block = formatChatReferences([{ ...base, comment: hostile, excerpt: hostile }])
      expect(block.match(/\n\[\/Mousse references\]/g)).toHaveLength(1)
      const parsed = extractChatReferences(`fix it\n\n${block}\n\ntrailing`)
      expect(parsed.text).toBe('fix it\n\ntrailing')
      expect(parsed.references).toHaveLength(1)
      expect(parsed.references[0].comment).toContain('[ /Mousse references]')
      expect(parsed.references[0].excerpt).toContain('[ Mousse references data="x"]')
      expect(parsed.references[0].excerpt).toContain('after [Mousse references data="x"]')
    })

    it('keeps a comment at the length cap that starts with a block marker through repeated parses', () => {
      for (const marker of ['[Mousse references', '[/Mousse references]']) {
        const comment = marker + 'x'.repeat(4096 - marker.length)
        // Composer style: the reference is parsed when stored, again for the pill, and again when formatted.
        const first = parseChatReference({ ...base, comment })
        expect(first).not.toBeNull()
        const second = parseChatReference(first)
        expect(second).toEqual(first)
        expect(second?.comment?.length).toBeLessThanOrEqual(4096)
        const block = formatChatReferences([first!])
        expect(block).not.toBe('')
        const extracted = extractChatReferences(`fix it\n\n${block}`)
        expect(extracted.text).toBe('fix it')
        expect(extracted.references).toEqual([first])

        const created = createReviewComment({ root: '/repo', path: 'a.ts', line: 1, comment, reviewScope: 'thread' })
        expect(created.comment!.length).toBeLessThanOrEqual(4096)
        expect(parseChatReference(created)).toEqual(created)
        expect(extractChatReferences(formatChatReferences([created])).references).toEqual([created])
      }
    })

    it('cuts an over-long excerpt instead of dropping it', () => {
      const parsed = parseChatReference({ ...base, excerpt: 'y'.repeat(50_000) })
      expect(parsed?.excerpt?.endsWith('\n…')).toBe(true)
      expect(parsed!.excerpt!.length).toBeLessThanOrEqual(4096 + 2)
    })

    it('throws when a comment is created with a malformed scope', () => {
      const params = { root: '/repo', path: 'a.ts', line: 1, comment: 'c' }
      for (const reviewScope of ['turn:', 'worktree', 'turn:a b', '']) {
        expect(() => createReviewComment({ ...params, reviewScope })).toThrow(/Invalid review scope/)
      }
    })

    it('round-trips endLine, comment, excerpt, scope and label through the message block', () => {
      const original = { ...base, excerpt: 'return 1' }
      const { references } = extractChatReferences(`text\n\n${formatChatReferences([original])}`)
      expect(references).toEqual([original])
    })

    it('builds an absolute path from a Windows or a POSIX root', () => {
      const input = { path: 'src/a.ts', line: 12, endLine: 15, comment: 'c', reviewScope: 'thread' }
      const windows = createReviewComment({ ...input, root: 'C:\\repo' })
      expect(windows.path).toBe('C:\\repo\\src\\a.ts')
      expect(windows.title).toBe('a.ts:12-15')
      expect(createReviewComment({ ...input, root: 'C:/repo/' }).path).toBe('C:\\repo\\src\\a.ts')
      expect(createReviewComment({ ...input, root: '/repo' }).path).toBe('/repo/src/a.ts')
      expect(createReviewComment({ ...input, root: '/repo', endLine: undefined }).title).toBe('a.ts:12')
      expect(parseChatReference(windows)).not.toBeNull()
    })

    it('caps the excerpt it is given and keeps a valid reference', () => {
      const comment = createReviewComment({
        root: '/repo', path: 'a.ts', line: 1, endLine: 500, comment: 'c', reviewScope: 'worktree:staged',
        excerpt: Array.from({ length: 500 }, (_v, i) => `l${i}`).join('\n')
      })
      expect(comment.excerpt?.endsWith('\n…')).toBe(true)
      expect(parseChatReference(comment)?.excerpt).toBe(comment.excerpt)
    })

    it('compares paths with normalised separators, ignoring case on Windows only', () => {
      expect(sameReviewFile('C:\\repo\\src\\a.ts', 'C:/repo/src/A.ts', 'win32')).toBe(true)
      expect(sameReviewFile('C:\\repo\\src\\a.ts', 'C:/repo/src/A.ts', 'linux')).toBe(false)
      expect(sameReviewFile('C:\\repo\\src\\a.ts', 'C:/repo/src/a.ts', 'linux')).toBe(true)
    })

    it('gives two comments on the same path and line different ids and keeps both', () => {
      const params = { root: '/repo', path: 'a.ts', line: 4, comment: 'one', reviewScope: 'thread' }
      const first = createReviewComment(params)
      const second = createReviewComment({ ...params, comment: 'two' })
      expect(first.id).not.toBe(second.id)
      const { references } = extractChatReferences(formatChatReferences([first, second]))
      expect(references.map((item) => item.comment)).toEqual(['one', 'two'])
    })

    it('renders the pill title of a review comment in a user message', () => {
      const content = `Please fix\n\n${formatChatReferences([{ ...base, excerpt: 'return 1' }])}`
      const messages = mousseToUIMessages([{ id: 'm2', role: 'user', content, timestamp: new Date().toISOString() } as ChatMessage])
      const markup = renderToStaticMarkup(createElement(UserMessage, { message: messages[0] }))
      expect(markup).toContain('a.ts:12-15')
      expect(markup).toContain('Turn 3: Rename this')
      expect(markup).not.toContain('Selected code')
    })
  })
})
