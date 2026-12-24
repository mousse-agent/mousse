/**
 * The files the owner sends with a chat message (`bots.chat.send` attachments): copied into the
 * bot's files folder under `attachments/<date>/`, with a safe name and never over another file; a
 * pasted file first waits in the temporary folder, as it has no path of its own.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROUTED_STAGE_DISK_RESERVE_BYTES } from '../../src/shared/bridge/routed'
import { copyBotAttachments, removeBotAttachments } from '../../src/mms/bots/chat/attachments'
import { chatInput } from '../../src/mms/bots/chat/BotChatService'
import { dropPastedFile, stagePastedFile } from '../../src/main/ipc/pastedFiles'
import { MAX_STAGED_FILE_BYTES } from '../../src/shared/attachedFilesMarker'
import { attachmentFileName } from '../../src/shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../src/shared/bots/personal/methods'

let base: string
let files: string
const at = new Date(2026, 10, 8, 21, 30).getTime()
const day = () => join(files, 'attachments', '2026-11-08')
/** A file the owner keeps somewhere, with `content`. */
function owned(name: string, content: string): { name: string; path: string } {
  const path = join(base, 'owner', name)
  writeFileSync(path, content)
  return { name, path }
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bot-attachments-'))
  files = join(base, 'files')
  mkdirSync(join(base, 'owner'))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const linkFails = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, link: (...args: Parameters<typeof fs.link>) => (linkFails.on ? Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' })) : fs.link(...args)) }
})
afterEach(() => {
  linkFails.on = false
})

describe('copyBotAttachments', () => {
  it('copies each file under attachments/<date>/, keeping the name the owner gave and the original', async () => {
    const pdf = owned('march.pdf', '%PDF')
    const saved = await copyBotAttachments(files, [pdf, owned('paste-1.png', 'png')], at)
    expect(saved).toEqual([{ name: 'march.pdf', path: join(day(), 'march.pdf') }, { name: 'paste-1.png', path: join(day(), 'paste-1.png') }])
    expect(readFileSync(join(day(), 'march.pdf'), 'utf8')).toBe('%PDF')
    expect(readFileSync(pdf.path, 'utf8')).toBe('%PDF')
  })

  it('never overwrites: a name taken that day gets (2), (3) before its extension', async () => {
    await copyBotAttachments(files, [owned('notes.md', 'one')], at)
    const [second, third] = await copyBotAttachments(files, [owned('notes.md', 'two'), { name: 'notes.md', path: join(base, 'owner', 'notes.md') }], at)
    expect(second!.path).toBe(join(day(), 'notes (2).md'))
    expect(third!.path).toBe(join(day(), 'notes (3).md'))
    expect(readFileSync(join(day(), 'notes.md'), 'utf8')).toBe('one')
  })

  it('keeps every copy inside the folder, whatever the name says', async () => {
    const file = owned('keys', 'x')
    const saved = await copyBotAttachments(files, [{ name: '../../.ssh/authorized_keys', path: file.path }, { name: '..\\..\\boot.ini', path: file.path }], at)
    expect(saved.map((entry) => entry.path)).toEqual([join(day(), 'authorized_keys'), join(day(), 'boot.ini')])
    // The message still names the files as the owner did.
    expect(saved.map((entry) => entry.name)).toEqual(['../../.ssh/authorized_keys', '..\\..\\boot.ini'])
  })

  it('copies nothing when one file is gone, a folder or too large', async () => {
    const kept = owned('kept.txt', 'kept')
    await expect(copyBotAttachments(files, [kept, { name: 'gone.txt', path: join(base, 'owner', 'gone.txt') }], at)).rejects.toThrow('gone.txt is no longer there.')
    await expect(copyBotAttachments(files, [kept, { name: 'owner', path: join(base, 'owner') }], at)).rejects.toThrow('owner is a folder. Attach the files in it instead.')
    expect(() => readdirSync(day())).toThrow()
  })

  // Rows: a file of the owner's (copied, so the bot never changes it, and held to the attach limit); a file this computer
  // holds for the message (`held`: linked, and held to the larger limit of a file sent from another device).
  it("copies the owner's own files and links a file held for the message, each to its own limit", async () => {
    const own = owned('notes.txt', 'mine')
    const arrived = owned('clip.mp4', 'video')
    const [copied, linked] = await copyBotAttachments(files, [own, { ...arrived, held: true }], at)
    expect(statSync(copied!.path).ino).not.toBe(statSync(own.path).ino)
    expect(statSync(linked!.path).ino).toBe(statSync(arrived.path).ino)
    // Over the attach limit: refused for the owner's file, taken for a held one.
    const large = owned('large.bin', '')
    truncateSync(large.path, MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    await expect(copyBotAttachments(files, [large], at)).rejects.toThrow('large.bin is larger than 50 MB.')
    expect(statSync((await copyBotAttachments(files, [{ ...large, held: true }], at))[0]!.path).size).toBe(MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
  })

  it('removes copies made for a message that was never recorded', async () => {
    const saved = await copyBotAttachments(files, [owned('a.txt', 'a')], at)
    removeBotAttachments(saved)
    expect(readdirSync(day())).toEqual([])
  })

  // Rows: room for the copy and the reserve (copied); room for the copy but not the reserve (refused, nothing left).
  it('copies a held file where the disk cannot link it only when the disk keeps its reserve after the copy', async () => {
    const arrived = { ...owned('clip.mp4', 'video'), held: true as const }
    linkFails.on = true
    const [copied] = await copyBotAttachments(files, [arrived], at, () => ROUTED_STAGE_DISK_RESERVE_BYTES + 5)
    expect(statSync(copied!.path).ino).not.toBe(statSync(arrived.path).ino)
    expect(readFileSync(copied!.path, 'utf8')).toBe('video')
    await expect(copyBotAttachments(files, [arrived], at, () => ROUTED_STAGE_DISK_RESERVE_BYTES + 4)).rejects.toMatchObject({
      code: 'storage_full',
      message: "The computer has 1 GB free, which isn't enough for this. Free up some space there and send it again."
    })
    expect(readdirSync(day())).toEqual(['clip.mp4'])
  })
})

describe('attachmentFileName', () => {
  it('drops folders and characters file systems refuse, and never leaves an empty or reserved name', async () => {
    expect(attachmentFileName('a/b/report.pdf')).toBe('report.pdf')
    expect(attachmentFileName('what?: "this" <one>|*.txt')).toBe('what__ _this_ _one___.txt')
    expect(attachmentFileName('..')).toBe('file')
    expect(attachmentFileName('  .hidden.  ')).toBe('hidden')
    expect(attachmentFileName('CON.txt')).toBe('_CON.txt')
  })
})

describe('chatInput', () => {
  it('lists the copies after the owner\'s words, or alone', async () => {
    const saved = [{ name: 'list.txt', path: '/p/bots/files/b1/attachments/2026-11-08/list.txt' }]
    expect(chatInput('Sum these up', saved)).toBe('Sum these up\n\nAttached files:\n- list.txt: /p/bots/files/b1/attachments/2026-11-08/list.txt')
    expect(chatInput('', saved)).toBe('Attached files:\n- list.txt: /p/bots/files/b1/attachments/2026-11-08/list.txt')
    expect(chatInput('Hi', [])).toBe('Hi')
  })
})

describe('stagePastedFile', () => {
  it('writes a pasted file to a temporary folder of its own, whatever its name says, and returns its path', async () => {
    const path = await stagePastedFile(base, 'thread', 'clip.mp4', new Uint8Array([0, 0, 0, 24]), at)
    expect(basename(path)).toBe('clip.mp4')
    expect(dirname(dirname(path))).toBe(join(base, 'mousse-pasted'))
    expect([...readFileSync(path)]).toEqual([0, 0, 0, 24])
    // The same name again never overwrites the first.
    expect(await stagePastedFile(base, 'bot', 'clip.mp4', new Uint8Array([1]), at)).not.toBe(path)
    for (const name of ['../../evil.sh', '..\\..\\evil.sh', '/etc/passwd', 'C:\\Windows\\evil.dll', 'con.txt', 'a<b>:c?.mp4', '..'])
      expect(dirname(dirname(await stagePastedFile(base, 'thread', name, new Uint8Array([1]), at)))).toBe(join(base, 'mousse-pasted'))
  })

  it('takes only a name and bytes, up to the limit of the composer it was pasted in', async () => {
    await expect(stagePastedFile(base, 'thread', '', new Uint8Array([1]), at)).rejects.toThrow('A pasted file needs a name.')
    await expect(stagePastedFile(base, 'thread', 'big.mp4', { byteLength: 1 }, at)).rejects.toThrow('A pasted file needs its bytes.')
    await expect(stagePastedFile(base, { kind: 'bot' }, 'a.png', new Uint8Array([1]), at)).rejects.toThrow('A pasted file needs a bot or a thread.')
    await expect(stagePastedFile(base, 'bot', 'big.png', new Uint8Array(MAX_BOT_CHAT_ATTACHMENT_BYTES + 1), at)).rejects.toThrow('big.png is larger than 50 MB.')
    await expect(stagePastedFile(base, 'thread', 'big.mp4', new Uint8Array(MAX_STAGED_FILE_BYTES + 1), at)).rejects.toThrow('big.mp4 is larger than 200 MB.')
  })

  it('clears what earlier pastes left more than a day ago', async () => {
    const old = await stagePastedFile(base, 'thread', 'old.png', new Uint8Array([1]), at)
    const day = 24 * 60 * 60 * 1000
    utimesSync(dirname(old), new Date(at - 2 * day), new Date(at - 2 * day))
    const recent = await stagePastedFile(base, 'bot', 'recent.png', new Uint8Array([1]), at)
    await stagePastedFile(base, 'thread', 'next.png', new Uint8Array([1]), at)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
  })

  it('drops a pasted file once it is kept elsewhere, and never any other file', async () => {
    const path = await stagePastedFile(base, 'thread', 'a.txt', new Uint8Array([1]), at)
    const other = await stagePastedFile(base, 'thread', 'b.txt', new Uint8Array([1]), at)
    const mine = join(base, 'mine.txt')
    writeFileSync(mine, 'mine')
    await dropPastedFile(base, path)
    for (const spelled of [mine, join(base, 'mousse-pasted', 'x', '..', '..', 'mine.txt')]) await dropPastedFile(base, spelled)
    expect([path, other, mine].map((file) => existsSync(file))).toEqual([false, true, true])
  })
})
