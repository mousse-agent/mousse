// @vitest-environment jsdom
/**
 * Files in a Group's message box and in its messages. Silent faults: a message that goes without a file it shows, a file
 * that follows a person to another account, a picture shown after access was lost, and where a photo was taken.
 * Inputs: a file that is added, removed while it is added, fails and is tried again; a send before all are ready; a
 * picture or a download answered after access was lost, cut short, or of other bytes than its message names.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createGroupFiles } from '../../src/renderer/stores/groupFiles'
import { withoutPhotoDetails } from '../../src/renderer/lib/photoDetails'
import { filesProblem, filesWarnings, GroupMessageFiles } from '../../src/renderer/components/groups/GroupMessageFiles'
import { canSendText } from '../../src/renderer/components/groups/groupMentions'
import { GROUP_FILE_CHUNK, type GroupMessageFile } from '../../src/shared/groupFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const place = { groupId: 'g', channelId: 'c' }
const BOX = JSON.stringify(['g', 'c', 'me'])
const coded = (code: string) => Object.assign(new Error(), { code })
const attached = (id: string, bytes: BlobPart = 'words', name = 'a.txt', type = 'text/plain') => ({ id, file: new File([bytes], name, { type }) })
const until = (check: () => void) => vi.waitFor(check)

/** Takes every file; `fail` refuses the next call of a method. */
function setup() {
  const fail = new Map<string, string>()
  const staged = new Map<string, { name: string; size: string; bytes: number[] }>()
  const gone: string[] = []
  const hold: { method?: string; release?: () => void } = {}
  let next = 0
  let content = new Uint8Array([1, 2, 3])
  const files = createGroupFiles((async (method: string, input: any) => {
    if (hold.method === method) await new Promise<void>((resolve) => (hold.release = resolve))
    const code = fail.get(method)
    fail.delete(method)
    if (code) throw coded(code)
    if (method === 'groups.files.offered') return { offered: true }
    if (method === 'groups.files.stage') {
      const fileId = 'f' + ++next
      staged.set(fileId, { name: input.name, size: input.size, bytes: [] })
      return { fileId }
    }
    if (method === 'groups.files.write') {
      const { bytes } = staged.get(input.fileId)!
      for (const byte of Buffer.from(input.data, 'base64')) bytes.push(byte)
      return { offset: '0', complete: false }
    }
    if (method === 'groups.files.unstage') return gone.push(input.fileId), {}
    const at = Number(input.offset)
    const piece = content.subarray(at, at + 2)
    return { offset: input.offset, size: String(content.length), sha256: 'x', data: Buffer.from(piece).toString('base64'), more: at + piece.length < content.length }
  }) as never)
  return { files, fail, staged, gone, hold, serve: (bytes: Uint8Array<ArrayBuffer>) => (content = bytes) }
}
const states = (files: ReturnType<typeof createGroupFiles>) => files.list(BOX).map((one) => one.state)

let revoked: string[]
beforeEach(() => {
  revoked = []
  let n = 0
  URL.createObjectURL = () => `blob:${++n}`
  URL.revokeObjectURL = (url) => void revoked.push(url)
})
afterEach(() => vi.restoreAllMocks())

it('knows nothing after a failed check, and never keeps the answer to an older one', async () => {
  const { files, fail, hold } = setup()
  const offered = () => files.store.getState().offered.get('g')
  await files.ask('g')
  expect(offered()).toBe(true)
  fail.set('groups.files.offered', 'unavailable')
  await files.ask('g')
  expect(offered()).toBeUndefined()

  // The server changed while it was asked: the answer that fails is the older one.
  hold.method = 'groups.files.offered'
  const first = files.ask('g')
  await until(() => expect(hold.release).toBeDefined())
  fail.set('groups.files.offered', 'unavailable')
  void files.ask('g')
  hold.method = undefined
  hold.release!()
  await first
  expect(offered()).toBe(true)

})

it('never shows what a Group answered the account before', async () => {
  const answers: Array<{ resolve(value: { offered: boolean }): void; reject(error: Error): void }> = []
  const files = createGroupFiles((() => new Promise((resolve, reject) => answers.push({ resolve, reject }))) as never)
  const seen: unknown[] = []
  files.store.subscribe((s) => seen.push(s.offered.get('g')))
  const asked = files.ask('g')
  files.forget()
  answers[0]!.resolve({ offered: true })
  await until(() => expect(answers).toHaveLength(2))
  answers[1]!.reject(coded('access_denied'))
  await asked
  expect(seen).not.toContain(true)
})

it('takes a good answer although messages keep coming, and asks once more only after a failed one', async () => {
  const answers: Array<{ resolve(value: { offered: boolean }): void; reject(error: Error): void }> = []
  const files = createGroupFiles((() => new Promise((resolve, reject) => answers.push({ resolve, reject }))) as never)
  const asked = files.ask('g')
  void files.ask('g', true)
  answers[0]!.reject(coded('unavailable'))
  await until(() => expect(answers).toHaveLength(2))
  void files.ask('g', true)
  answers[1]!.resolve({ offered: true })
  await asked
  expect(answers).toHaveLength(2)
  expect(files.store.getState().offered.get('g')).toBe(true)
})

it('is ready only once every file is, and hands over exactly those', async () => {
  const { files, staged, hold } = setup()
  hold.method = 'groups.files.write'
  files.set(BOX, place, 'me', [attached('1'), attached('2', new Uint8Array(GROUP_FILE_CHUNK + 1), 'b.bin', '')])
  expect(files.ready(BOX)).toBeUndefined()
  await until(() => expect(hold.release).toBeDefined())
  hold.method = undefined
  hold.release!()
  await until(() => expect(files.ready(BOX)).toHaveLength(2))
  expect(files.ready(BOX)).toMatchObject([{ fileId: 'f1', name: 'a.txt', size: '5' }, { fileId: 'f2', type: 'application/octet-stream', size: String(GROUP_FILE_CHUNK + 1) }])
  expect(staged.get('f2')!.bytes).toHaveLength(GROUP_FILE_CHUNK + 1)
  const sent = files.ready(BOX)!.slice(0, 1)
  files.taken(BOX, sent)
  expect(files.ready(BOX)).toMatchObject([{ fileId: 'f2' }])
})

it('keeps a file that failed in its place, holds the message, and adds it again when asked', async () => {
  const { files, fail, gone } = setup()
  fail.set('groups.files.write', 'storage_unavailable')
  files.set(BOX, place, 'me', [attached('1')])
  await until(() => expect(states(files)).toEqual(['failed']))
  expect(gone).toEqual(['f1'])
  expect(files.ready(BOX)).toBeUndefined()
  files.retry(BOX, place, 'me')
  await until(() => expect(files.ready(BOX)).toMatchObject([{ fileId: 'f2' }]))
})

it('lets go of a file that was removed while it was added, and of every one when its box is lost', async () => {
  const { files, gone, hold } = setup()
  hold.method = 'groups.files.write'
  files.set(BOX, place, 'me', [attached('1')])
  await until(() => expect(hold.release).toBeDefined())
  files.set(BOX, place, 'me', [])
  hold.method = undefined
  hold.release!()
  await until(() => expect(gone).toEqual(['f1']))
  files.set(BOX, place, 'me', [attached('2')])
  await until(() => expect(states(files)).toEqual(['ready']))
  files.clear(() => true)
  expect(files.list(BOX)).toEqual([])
  expect(gone).toEqual(['f1', 'f2'])
})

it('explains when the account is unknown instead of showing a generic add failure', async () => {
  const { files, fail } = setup()
  files.set(BOX, place, undefined, [attached('1', 'a', 'notes.txt')])
  await until(() => expect(states(files)).toEqual(['failed']))
  expect(filesProblem(files.list(BOX))).toBe('Mousse couldn’t confirm your account yet to add notes.txt. Try again in a moment.')
  files.set(BOX, place, undefined, [attached('1', 'a', 'notes.txt'), attached('2', 'b', 'other.txt')])
  await until(() => expect(states(files)).toEqual(['failed', 'failed']))
  expect(filesProblem(files.list(BOX))).toBe('Mousse couldn’t confirm your account yet to add 2 files. Try again in a moment.')
  fail.set('groups.files.stage', 'unavailable')
  files.set(BOX, place, 'me', [attached('3', 'c', 'third.txt')])
  await until(() => expect(states(files)).toEqual(['failed']))
  expect(filesProblem(files.list(BOX))).toBe('Mousse couldn’t add third.txt just now.')
})

it('revokes preview URLs when files are removed or cleared, and keeps them when handed to a sent message', async () => {
  const { files } = setup()
  const kept = { ...attached('1', 'a', 'a.png', 'image/png'), previewUrl: 'blob:keep' }
  const dropped = { ...attached('2', 'b', 'b.png', 'image/png'), previewUrl: 'blob:drop' }
  const cleared = { ...attached('3', 'c', 'c.png', 'image/png'), previewUrl: 'blob:clear' }
  files.set(BOX, place, 'me', [kept, dropped])
  await until(() => expect(states(files)).toEqual(['ready', 'ready']))
  files.set(BOX, place, 'me', [kept])
  expect(revoked).toEqual(['blob:drop'])
  const sent = files.ready(BOX)!
  files.taken(BOX, sent)
  expect(revoked).toEqual(['blob:drop'])
  expect(files.preview(sent[0]!.fileId)).toBe('blob:keep')
  files.set(BOX, place, 'me', [cleared])
  await until(() => expect(states(files)).toEqual(['ready']))
  files.clear(() => true)
  expect(revoked).toEqual(['blob:drop', 'blob:clear'])
})

const file: GroupMessageFile = { index: 0, name: 'a.png', type: 'image/png', size: '3', sha256: 'x' }
const of = { ...place, messageId: 'm', file }

it('reads a picture once, and never shows one that comes after access was lost', async () => {
  const { files, hold } = setup()
  expect(await files.picture(of)).toBe(await files.picture(of))
  files.forget('g', 'c')
  expect(files.shown(of)).toBeUndefined()
  expect(revoked).toHaveLength(1)
  hold.method = 'groups.files.read'
  const late = files.picture(of)
  await until(() => expect(hold.release).toBeDefined())
  files.forget('g', 'c')
  hold.method = undefined
  hold.release!()
  await expect(late.catch((error) => error.code)).resolves.toBe('withdrawn')
  expect(files.shown(of)).toBeUndefined()
})

it.each([
  ['is shorter than its message says', new Uint8Array([1, 2]), 'trust_failed'],
  ['is longer than its message says', new Uint8Array([1, 2, 3, 4]), 'trust_failed']
])('takes no file that %s', async (_, bytes, code) => {
  const { files, serve } = setup()
  serve(bytes)
  await expect(files.download(of, () => true)).rejects.toMatchObject({ code })
})

it.each([
  ['invalid_request', 'This file is damaged', false],
  ['unavailable', 'Try again', true]
])('says what became of a picture refused with %s, and offers to load it again only where that can help', async (code, words, again) => {
  const { files, fail } = setup()
  fail.set('groups.files.read', code)
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(createElement(GroupMessageFiles, { files: [file], source: files, at: { ...place, messageId: 'm' }, onSize: () => undefined })))
  await act(() => vi.waitFor(() => expect(host.textContent).toContain(words)))
  expect(host.textContent!.includes('Try again')).toBe(again)
  // `fail` refuses one read: another one would have shown the picture.
  expect(host.querySelector('img')).toBeNull()
  act(() => root.unmount())
})

it('draws a list of thousands of files in portions, each in its place', async () => {
  const { files } = setup()
  const many = Array.from({ length: 1300 }, (_, index) => ({ ...file, index, name: `${index}.txt`, type: 'text/plain' }))
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(createElement(GroupMessageFiles, { files: many, source: files, at: { ...place, messageId: 'm' }, onSize: () => undefined })))
  const names = () => [...host.querySelectorAll('.group-file-name')].map((one) => one.textContent)
  const more = () => [...host.querySelectorAll('button')].find((one) => one.textContent!.startsWith('Show'))
  const seen: [number, string | undefined][] = [[names().length, more()?.textContent ?? undefined]]
  while (more()) {
    act(() => more()!.click())
    seen.push([names().length, more()?.textContent ?? undefined])
  }
  expect(seen).toEqual([[100, 'Show 500 more of 1,200'], [600, 'Show 500 more of 700'], [1100, 'Show 200 more'], [1300, undefined]])
  expect(names()).toEqual(many.map((one) => one.name))
  act(() => root.unmount())
})

it('draws no file again when more of a long list are shown, or the message is drawn again for nothing', async () => {
  const { files } = setup()
  let drawn = 0
  const many = Array.from({ length: 700 }, (_, index) => {
    const one = { ...file, index, name: `${index}.txt` } as GroupMessageFile
    // Every row reads the type of its file while it is drawn.
    return Object.defineProperty(one, 'type', { get: () => (drawn++, 'text/plain') })
  })
  const host = document.createElement('div')
  const list = createRoot(host)
  const show = () => list.render(createElement(GroupMessageFiles, { files: many, source: files, at: { ...place, messageId: 'm' }, onSize: () => undefined }))
  act(show)
  const each = drawn / 100
  expect(each).toBeGreaterThan(0)
  drawn = 0
  act(show)
  expect(drawn).toBe(0)
  const button = host.querySelector<HTMLElement>('.group-files > button')!
  act(() => button.click())
  expect(drawn).toBe(500 * each)
  // A browser styles every file again when something comes or goes after them: new ones come last in their own box, and
  // the button stays, hidden, once all are there.
  expect(host.querySelector('.group-files > div')!.lastElementChild!.querySelectorAll('.group-file')).toHaveLength(500)
  act(() => button.click())
  expect(host.querySelectorAll('.group-file')).toHaveLength(700)
  expect(host.querySelector('.group-files > button')).toBe(button)
  expect(button.style.display).toBe('none')
  act(() => list.unmount())
})

it('sends files without words, but no reply or blank line without either', () => {
  const reply = { messageId: 'm1', sender: 'Sam', text: 'Which crane?' }
  expect([canSendText('', undefined, [1]), canSendText('', reply, [1]), canSendText('  ', undefined, []), canSendText('', reply)]).toEqual([true, true, false, false])
})

/** A JPEG with a GPS position in its EXIF block, on its side (orientation 6). */
function photo(): Uint8Array<ArrayBuffer> {
  const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, ...Buffer.from('GPS 12.97N 77.59E')]
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif, 0xff, 0xdb, 0, 4, 9, 9, 0xff, 0xda, 0, 2, 7, 7, 7, 0xff, 0xd9])
}
it('takes where a photo was taken out of it, and leaves the picture and which way up it goes', async () => {
  const { file: clean, left } = await withoutPhotoDetails(new File([photo()], 'p.jpg', { type: 'image/jpeg' }))
  expect(left).toBe(false)
  const bytes = Buffer.from(await clean.arrayBuffer())
  expect(bytes.toString('latin1')).not.toContain('GPS')
  expect(bytes.subarray(-13).equals(Buffer.from(photo()).subarray(-13))).toBe(true)
  // Cleaned again it is the same: the orientation is all that is left to find.
  expect(Buffer.from(await (await withoutPhotoDetails(clean)).file.arrayBuffer()).equals(bytes)).toBe(true)
  const text = new File(['GPS'], 'n.txt', { type: 'text/plain' })
  expect(await withoutPhotoDetails(text)).toEqual({ file: text, left: false })
})

/** A WebP whose EXIF block has a GPS position and says that it lies on its side (orientation 6). */
function webp(): Uint8Array<ArrayBuffer> {
  const block = (name: string, ...data: number[]) => [...Buffer.from(name), data.length, 0, 0, 0, ...data, ...(data.length % 2 ? [0] : [])]
  const exif = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, ...Buffer.from('GPS 12.97N 77.59E')]
  const blocks = [...block('VP8X', 0x1c, 0, 0, 0, 1, 0, 0, 1, 0, 0), ...block('VP8L', 1, 2, 3), ...block('EXIF', ...exif), ...block('XMP ', ...Buffer.from('GPS too'))]
  return new Uint8Array([...Buffer.from('RIFF'), blocks.length + 4, 0, 0, 0, ...Buffer.from('WEBP'), ...blocks])
}
it.each(['image/webp', '', 'image/png'])('takes it out of a WebP that says its type is "%s", and leaves a file whose blocks and sizes are right', async (type) => {
  const { file: clean, left } = await withoutPhotoDetails(new File([webp()], 'p.webp', { type }))
  const bytes = Buffer.from(await clean.arrayBuffer())
  expect(left).toBe(false)
  expect(bytes.toString('latin1')).not.toMatch(/GPS|XMP /)
  expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8)
  // Transparency (0x10) and its EXIF block (0x08), which now only says how the picture is turned; no XMP (0x04).
  expect(bytes[20]).toBe(0x18)
  expect(bytes.subarray(30, 42)).toEqual(Buffer.from([...Buffer.from('VP8L'), 3, 0, 0, 0, 1, 2, 3, 0]))
  expect(bytes.subarray(42, 46).toString()).toBe('EXIF')
  expect(bytes[42 + 8 + 19]).toBe(6)
})

it.each([
  ['a photo of a kind it can’t clean', { id: '1', file: new File(['x'], 'beach.HEIC') }, 'beach.HEIC'],
  ['a photo it can’t read', { id: '1', file: new File([photo().subarray(0, 12)], 'cut.jpg', { type: 'image/jpeg' }) }, 'cut.jpg'],
  ['a long paste with a key in it', { id: '1', pastedText: true, file: new File(['log\nuse sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA\n'], 'p.txt', { type: 'text/plain' }) }, 'holds a key'],
  ['a long paste without one', { id: '1', pastedText: true, file: new File(['log'], 'p.txt', { type: 'text/plain' }) }, undefined],
  ['a photo it cleaned', { id: '1', file: new File([photo()], 'p.jpg', { type: 'image/jpeg' }) }, undefined]
])('warns of %s where that is due, and holds nothing back', async (_, one, words) => {
  const { files } = setup()
  files.set(BOX, place, 'me', [one])
  await until(() => expect(states(files)).toEqual(['ready']))
  const warnings = filesWarnings(files.list(BOX))
  if (words === undefined) return expect(warnings).toEqual([])
  expect(warnings).toEqual([{ title: expect.stringContaining(words), about: files.list(BOX) }])
})

it('warns of a key and of a photo in the same message, each about its own file', async () => {
  const { files } = setup()
  files.set(BOX, place, 'me', [
    { id: '1', pastedText: true, file: new File(['sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'], 'p.txt', { type: 'text/plain' }) },
    { id: '2', file: new File(['x'], 'beach.heic') }
  ])
  await until(() => expect(states(files)).toEqual(['ready', 'ready']))
  expect(filesWarnings(files.list(BOX)).map(({ about }) => about.map((one) => one.attached.id))).toEqual([['1'], ['2']])
})
