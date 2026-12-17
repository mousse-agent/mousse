/**
 * The Localstaging panel's main side (src/main/localstaging/localstagingPanel.ts), called through the IPC handlers it
 * registers, as the window calls them. Marks live in a real home folder; `gh` is a recording stand-in, so nothing is
 * ever posted to GitHub.
 *
 * Inputs: the app's flavour (Mousse, localstaging) × the manifest (there, missing, not a manifest); a mark (works,
 * broken, the same again, a note) × what happens next (a restart, a new version with the same PR head, a new head);
 * Send (posted, refused for a PR not in the build, refused with no note, gh failing) then Undo.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) },
    removeHandler: (channel: string) => { handlers.delete(channel) }
  }
}))

const { startLocalstagingPanel } = await import('../src/main/localstaging/localstagingPanel')
const { APP_FLAVOURS } = await import('../src/shared/appFlavour')
const { LOCALSTAGING_IPC } = await import('../src/shared/localstaging')
type Result = import('../src/shared/localstaging').LocalstagingResult
type State = import('../src/shared/localstaging').LocalstagingPanelState

const root = mkdtempSync(join(tmpdir(), 'localstaging-panel-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const BASE = '41b9d47aa0c3e5f1b2d4c6e8a0b2c4d6e8f0a1b2'
const HEAD_A = 'aaaaaaa1111111111111111111111111111111111'.slice(0, 40)
const HEAD_B = 'bbbbbbb2222222222222222222222222222222222'.slice(0, 40)
const HEAD_C = 'ccccccc3333333333333333333333333333333333'.slice(0, 40)

function manifest(id: string, heads: { a?: string } = {}) {
  return {
    id,
    version: '0.3.1-localstaging.1',
    base: BASE,
    commit: 'f'.repeat(40),
    tree: 'e'.repeat(40),
    builtAt: '2026-12-17T14:30:00.000Z',
    repo: 'mousse-agent/mousse',
    included: [
      { number: 3298, title: 'fix(settings): Hide all hides every model', summary: 'Hide all left half the models on.', url: 'https://github.com/mousse-agent/mousse/pull/3298', head: heads.a ?? HEAD_A, files: ['src/renderer/x.tsx'], nothingToTry: false },
      { number: 3295, title: 'fix(usage): limits show', url: 'https://github.com/mousse-agent/mousse/pull/3295', head: HEAD_B, files: ['src/mms/y.ts'], nothingToTry: false },
      { number: 3261, title: 'test(codex): cut note', url: 'https://github.com/mousse-agent/mousse/pull/3261', head: HEAD_C, files: ['tests/z.test.ts'], nothingToTry: true }
    ],
    leftOut: [{ number: 3299, title: 'One Allow lets a phone in', url: 'https://github.com/mousse-agent/mousse/pull/3299', reason: 'clash-pr', with: 3314, files: ['ENGINE_COMMIT'], line: '#3299 clashes with #3314 in ENGINE_COMMIT' }],
    checks: { typecheck: { errors: 0, files: [] } },
    helpersMissing: []
  }
}

let n = 0
function appWith(content: unknown | undefined): string {
  const app = join(root, `app-${++n}`)
  mkdirSync(app, { recursive: true })
  if (content !== undefined) writeFileSync(join(app, 'localstaging.json'), typeof content === 'string' ? content : JSON.stringify(content))
  return app
}

interface GhCall { args: string[]; label?: string }
function fakeGh(answer: (args: string[]) => string | Error = () => JSON.stringify({ id: 9001, url: 'https://github.com/mousse-agent/mousse/pull/3298#issuecomment-9001' })) {
  const calls: GhCall[] = []
  const run = async (executable: string, args: readonly string[], options?: { userRequested?: { label: string } }) => {
    expect(executable).toBe('gh')
    calls.push({ args: [...args], label: options?.userRequested?.label })
    const out = answer([...args])
    if (out instanceof Error) throw out
    return { stdout: out, stderr: '' }
  }
  return { calls, run }
}

const call = async (channel: string, ...args: unknown[]) => {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler for ${channel}`)
  return handler({}, ...args)
}
const get = () => call(LOCALSTAGING_IPC.get) as Promise<State | null>
const mark = (pr: number, verdict: string | null) => call(LOCALSTAGING_IPC.mark, pr, verdict) as Promise<Result>
const note = (pr: number, text: string) => call(LOCALSTAGING_IPC.note, pr, text) as Promise<Result>
const send = (pr: number, text: string) => call(LOCALSTAGING_IPC.send, pr, text) as Promise<Result>
const undoSend = (pr: number) => call(LOCALSTAGING_IPC.undoSend, pr) as Promise<Result>

const start = (options: { flavour?: 'mousse' | 'localstaging'; app: string; home: string; gh?: ReturnType<typeof fakeGh> }) =>
  startLocalstagingPanel({ flavour: APP_FLAVOURS[options.flavour ?? 'localstaging'], appPath: options.app, home: options.home, runGh: (options.gh ?? fakeGh()).run as never })

beforeEach(() => handlers.clear())

describe('which app has a panel', () => {
  it.each([
    ['Mousse, even with a manifest beside it', 'mousse', manifest('v1')],
    ['localstaging with no manifest', 'localstaging', undefined],
    ['localstaging with a file that is not a manifest', 'localstaging', '{"id": 3, "included": "no"}'],
    ['localstaging with a broken file', 'localstaging', '{not json']
  ] as const)('%s answers null and takes no marks', async (_name, flavour, content) => {
    start({ flavour, app: appWith(content), home: join(root, `home-${++n}`) })
    expect(await get()).toBeNull()
    expect(handlers.has(LOCALSTAGING_IPC.mark)).toBe(false)
  })

  it('localstaging with its manifest answers the version and its PRs', async () => {
    start({ app: appWith(manifest('20261217-1430-1a2b3c4')), home: join(root, `home-${++n}`) })
    const state = await get()
    expect(state?.manifest.id).toBe('20261217-1430-1a2b3c4')
    expect(state?.manifest.base).toBe(BASE)
    expect(state?.manifest.included.map((pr) => [pr.number, pr.summary ?? null, pr.nothingToTry])).toEqual([[3298, 'Hide all left half the models on.', false], [3295, null, false], [3261, null, true]])
    expect(state?.manifest.leftOut).toEqual([expect.objectContaining({ number: 3299, line: '#3299 clashes with #3314 in ENGINE_COMMIT' })])
    expect(state?.marks).toEqual({})
  })
})

describe('marks', () => {
  it('keeps works and broken across a restart; the same mark again clears it', async () => {
    const home = join(root, `home-${++n}`)
    const app = appWith(manifest('v1'))
    start({ app, home })
    expect((await mark(3298, 'works')).ok).toBe(true)
    await mark(3295, 'broken')
    await note(3295, 'The limits row is empty')
    start({ app, home }) // a restart: a new process reads the same home
    let state = await get()
    expect(state?.marks[3298]?.verdict).toBe('works')
    expect(state?.marks[3295]).toMatchObject({ verdict: 'broken', note: 'The limits row is empty', versionId: 'v1' })

    await mark(3298, null)
    state = await get()
    expect(state?.marks[3298]).toBeUndefined()
    expect(state?.marks[3295]?.verdict).toBe('broken')
  })

  it('keeps a mark in a new version while the PR head is the same, and drops it for a new head', async () => {
    const home = join(root, `home-${++n}`)
    start({ app: appWith(manifest('v1')), home })
    await mark(3298, 'works')
    await mark(3295, 'broken')

    start({ app: appWith(manifest('v2')), home }) // an update: same heads
    let state = await get()
    expect(state?.marks[3298]).toMatchObject({ verdict: 'works', versionId: 'v1' })
    expect(state?.marks[3295]?.verdict).toBe('broken')

    start({ app: appWith(manifest('v3', { a: 'd'.repeat(40) })), home }) // #3298 got a new commit
    state = await get()
    expect(state?.marks[3298]).toBeUndefined()
    expect(state?.marks[3295]?.verdict).toBe('broken')
  })

  it('refuses a PR that is not in this version', async () => {
    start({ app: appWith(manifest('v1')), home: join(root, `home-${++n}`) })
    const result = await mark(3299, 'works')
    expect(result.ok).toBe(false)
    expect((await get())?.marks).toEqual({})
  })
})

describe('Send to #N and Undo', () => {
  it('posts the note on that PR as the owner, saying it is from localstaging, then Undo deletes it', async () => {
    const gh = fakeGh()
    start({ app: appWith(manifest('20261217-1430-1a2b3c4')), home: join(root, `home-${++n}`), gh })
    await mark(3298, 'broken')
    const sent = await send(3298, '  Hide all still leaves Claude on.  ')
    expect(sent).toMatchObject({ ok: true, comment: { id: 9001, url: expect.stringContaining('issuecomment-9001') } })

    expect(gh.calls).toHaveLength(1)
    const [post] = gh.calls
    expect(post.args.slice(0, 4)).toEqual(['api', '-X', 'POST', 'repos/mousse-agent/mousse/issues/3298/comments'])
    expect(post.label).toBe('Send to #3298')
    const body = post.args[post.args.indexOf('-f') + 1]
    expect(body.startsWith('body=')).toBe(true)
    expect(body).toContain('localstaging')
    expect(body).toContain('Hide all still leaves Claude on.')
    expect(body).toContain('20261217-1430-1a2b3c4')
    expect(body).toContain('#3295')
    expect(body).toContain('#3261')
    expect(body).not.toContain('#3299')

    let state = await get()
    expect(state?.marks[3298]).toMatchObject({ verdict: 'broken', note: 'Hide all still leaves Claude on.', comment: { id: 9001 } })

    expect((await undoSend(3298)).ok).toBe(true)
    expect(gh.calls[1].args).toEqual(['api', '-X', 'DELETE', 'repos/mousse-agent/mousse/issues/comments/9001'])
    state = await get()
    expect(state?.marks[3298]).toMatchObject({ verdict: 'broken', note: 'Hide all still leaves Claude on.' })
    expect(state?.marks[3298]?.comment).toBeUndefined()
  })

  it.each([
    ['a PR not in this version', 3299, 'broken'],
    ['an empty note', 3298, '   ']
  ])('posts nothing for %s', async (_name, pr, text) => {
    const gh = fakeGh()
    start({ app: appWith(manifest('v1')), home: join(root, `home-${++n}`), gh })
    const result = await send(pr, text)
    expect(result.ok).toBe(false)
    expect(gh.calls).toHaveLength(0)
  })

  it('says why when gh fails, and keeps no comment', async () => {
    const gh = fakeGh(() => Object.assign(new Error('gh failed'), { stderr: 'To get started with GitHub CLI, please run:  gh auth login' }))
    start({ app: appWith(manifest('v1')), home: join(root, `home-${++n}`), gh })
    await mark(3298, 'broken')
    const result = await send(3298, 'Broken')
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('gh auth login') })
    expect((await get())?.marks[3298]?.comment).toBeUndefined()
  })
})
