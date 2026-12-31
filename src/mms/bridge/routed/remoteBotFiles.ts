import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, rmSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import type { NodeId } from '../../../shared/net'
import { attachmentFileName } from '../../../shared/bots/personal/attachments'
import { REMOTE_BOT_FILE_BYTES, REMOTE_BOT_LARGE_FILE_BYTES, isBotFileRef, isSvgName } from '../../../shared/bots/personal/remoteFiles'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { isUnreachedCode } from '../../../shared/bridge/computerErrors'
import { looksLikeSvg, remoteFileType, sniffImage } from '../remote/botFiles'
import { Lanes } from './lanes'
import { asPictureInfo, pictureInfoOfBytes, thumbnailWidth, type PictureInfo } from '../../../shared/pictureInfo'
import { webImageAddress } from '../../../shared/replyImages'

/** One page of a file, as the bot's computer answers `bots.chat.file`. */
export interface RemoteFilePage {
  name: string
  mime: string
  size: number
  offset: number
  dataB64: string
  image?: true
  /** The first page of a picture, from a newer computer: what it is (`PictureInfo`). */
  info?: unknown
  /** The pages are of the picture drawn smaller (`width` asked): its size, and the hash of the original it was drawn from. */
  thumb?: unknown
}

/** One piece of a picture from the web a bot's message shows, as the bot's computer answers `bots.chat.webPicture`. */
export interface RemoteWebPiece {
  mime: string
  size: number
  offset: number
  dataB64: string
  /** The first piece: what the picture is (`PictureInfo`). */
  info?: unknown
  /** The pieces are of the picture drawn smaller (`width` asked): its size, and the hash of the copy it was drawn from. */
  thumb?: unknown
}

/** What a read asks of the bot's computer beyond the page (`bots.chat.file` version 2). */
export interface RemoteFileAsk {
  width?: number
  describe?: true
}

/** A file of another computer's bot, kept here: where it is on this computer, and what it is. */
export interface RemoteBotFile {
  path: string
  name: string
  size: number
  /** A picture read from its computer just now: what that computer says it is. Absent for a copy answered from here. */
  info?: PictureInfo
  /**
   * The copy kept here, answered while that computer could not be asked (away, too slow, or Bridge off): it may be older
   * than the file there, and than the bytes a message names.
   */
  kept?: true
}

/** Pages of one file asked for at once: the next ones are on their way while one is written. */
export const REMOTE_BOT_FILE_PAGES_AT_ONCE = 4

/** The bytes the copies of other computers' bots' files may take here, all together. */
export const REMOTE_BOT_FILES_BYTES = 512 * 1024 * 1024
/** The copies of other computers' bots' files kept here at most. */
export const REMOTE_BOT_FILES_COUNT = 2000

export interface RemoteBotFilesOptions {
  /** Where the copies are kept: `<profileHome>/bots/remote-files`. */
  folder: string
  /** Reads one page of `ref` from the bot's computer (`bots.chat.file`), with what `ask` adds for a newer one. */
  read(node: NodeId, botId: string, ref: string, offset: number, signal?: AbortSignal, ask?: RemoteFileAsk): Promise<RemoteFilePage>
  /**
   * Reads one piece of a picture from the web that message `messageId` of the bot shows (`bots.chat.webPicture`), drawn
   * `width` wide when that computer draws one. Without it, no picture from the web is kept here.
   */
  readWeb?(node: NodeId, botId: string, messageId: string, src: string, offset: number, signal?: AbortSignal, width?: number): Promise<RemoteWebPiece>
  /** Whether the bot's computer takes `width` and `describe` (`bots.chat.file` version 2). Default: no. */
  pictures?(node: NodeId): Promise<boolean>
  /**
   * Whether Bridge is on here; while it is off, a copy kept here is answered as it is. Whether the bot's computer can be
   * reached is the read's to say (`read`, gated on its status): one that can't, or does not answer in time, answers with
   * the copy too.
   */
  enabled(): boolean
  /** Reads at once to one computer; the rest wait. Default 2. */
  readsPerComputer?: number
  /** Pages of one file asked for at once. Default `REMOTE_BOT_FILE_PAGES_AT_ONCE`. */
  pagesAtOnce?: number
  /** The bytes all copies may take. Default `REMOTE_BOT_FILES_BYTES`. */
  maxBytes?: number
  /** How many copies are kept. Default `REMOTE_BOT_FILES_COUNT`. */
  maxFiles?: number
}

const isPage = (value: unknown): value is RemoteFilePage => {
  const page = value as Partial<RemoteFilePage> | null
  return !!page && typeof page.name === 'string' && typeof page.mime === 'string' && Number.isSafeInteger(page.size) &&
    Number.isSafeInteger(page.offset) && typeof page.dataB64 === 'string'
}
const unreadable = (): DomainRpcError => new DomainRpcError('bad_reply', 'The other computer sent an unreadable file.')
const dropped = (): DomainRpcError => new DomainRpcError('bot_not_found', 'This bot is gone.')
/**
 * A copy being written goes under a name of its own until it is whole: `.tmp-<run>-<uuid>`, `<run>` naming the
 * `RemoteBotFiles` that writes it, so only what earlier runs left half written is ever taken for litter. No kept name
 * starts with a dot (`attachmentFileName` takes them off), so this one is never taken for a copy.
 */
const TEMP = '.tmp-'

/** Where a bot's folder here says which picture from the web each of its messages was shown with (`fetchWeb`). */
const WEB_SHOWN = 'web-shown.json'
/** Messages' pictures from the web remembered per bot; past it, the oldest go. */
export const WEB_SHOWN_KEPT = 2000
/**
 * Where a bot's folder here says which message each of its files' copies was last read or checked for (`fetch` with a
 * message): by the copy's place, the message's id. A message that hands the file again under the same name may hand
 * other bytes of the same size and first page; only that computer's content hash, or a read, says which.
 */
const READ_FOR = 'read-for.json'
/** A copy this computer just sent (`seed`): the bytes of the message it goes with, whichever asks first. */
const SEEDED = ''
const isHash = (value: string): boolean => /^[0-9a-f]{64}$/.test(value)
const isMessageId = (value: string): boolean => value.length <= 256

/** A copy kept here: how large it is, and when it was last shown (for the least recently used to go first). */
interface Kept {
  size: number
  used: number
}

/**
 * The files of other computers' bots that this computer's windows show (pictures in their chats), each copied here
 * once from the bot's files folder there, a page at a time (`bots.chat.file`), so the window shows it as it shows a
 * file of this computer. The copy is checked again on each look: its size and first page against the bot's file now.
 * While that computer is away a copy kept here still shows. A bot lost here (`dropBots`, `dropComputer`) takes its
 * copies with it, and a read or a copy still under way for it stops and writes nothing.
 *
 * The copies take at most `maxBytes` and `maxFiles` in all (named defaults); past either, the least recently shown go.
 * A picture is kept only if its bytes are one (PNG, JPEG, GIF or WebP), whatever the other computer says; an SVG never.
 *
 * Reads have their own small pool per computer (`readsPerComputer`), apart from routed large reads and from bot
 * calls, so a chat never waits behind pictures, and pictures never wait behind threads. Nothing here runs at start:
 * what is kept is listed the first time a file is asked for.
 */
export class RemoteBotFiles {
  private readonly loading = new Map<string, Promise<RemoteBotFile>>()
  /** The content hash each read under way was asked for (`fetch`), by place; absent for one that named none. */
  private readonly loadingAs = new Map<string, string>()
  /** The reads of each file's place, one after another (`fetch`): the last one asked, settled either way. */
  private readonly turns = new Map<string, Promise<void>>()
  /** Reads for a message under way or waiting their turn, by place and message, so two for one message are one. */
  private readonly forMessages = new Map<string, Map<string, Promise<RemoteBotFile>>>()
  /** Files just sent, being copied in as their copies (`seed`); never fails. */
  private readonly seeding = new Map<string, Promise<void>>()
  private readonly reads: Lanes
  /** Bumped when a computer's or a bot's copies are dropped: work begun before writes nothing. */
  private readonly drops = new Map<string, number>()
  /** Reads under way, so a drop stops them. */
  private readonly running = new Set<{ node: string; botId: string; stop: AbortController }>()
  private listed?: Promise<Map<string, Kept>>
  /** Each copy's content hash, by its path, for the version (size and write time) it was read at. */
  private readonly hashes = new Map<string, { stamp: string; hash: string }>()
  private last = 0
  /**
   * What each bot's folder here remembers, by the file's path (`WEB_SHOWN`: which picture from the web each message was
   * shown with; `READ_FOR`: which message each copy was read for). Read from the bot's folder once, and kept there.
   */
  private readonly records = new Map<string, Promise<Map<string, string>>>()
  /** Writes of each of those files, one after another. */
  private readonly recordWrites = new Map<string, Promise<void>>()
  /** Copies being moved into their places (`exclusive`), by place. */
  private readonly settling = new Map<string, Promise<void>>()
  /** This run's copies being written start so (`TEMP`); a temp file named otherwise was left by an earlier run. */
  private readonly temp = `${TEMP}${randomUUID().slice(0, 8)}-`

  constructor(private readonly options: RemoteBotFilesOptions) {
    this.reads = new Lanes(options.readsPerComputer ?? 2)
  }

  /** Where the copy of `ref` of `node`'s bot `botId` goes; the folder holds only that file. */
  private placeOf(node: NodeId, botId: string, ref: string): string {
    return join(this.options.folder, node, botId, createHash('sha256').update(ref).digest('hex').slice(0, 32))
  }

  private stamp(node: string, botId: string): string {
    return `${this.drops.get(node) ?? 0}|${this.drops.get(`${node}\n${botId}`) ?? 0}`
  }

  private now(): number {
    this.last = Math.max(Date.now(), this.last + 1)
    return this.last
  }

  /**
   * The copy of `ref`, read from the bot's computer when there is none here or the file there changed. `hash`: the
   * content hash the message that shows it gives (`PictureInfo.hash`); a copy here with those bytes is the file, and is
   * answered without asking the bot's computer. `width`: a picture to show in a box that wide: its copy drawn that wide
   * (`thumb-<width>-<hash of the original>.webp`), when the bot's computer draws one; the file itself otherwise.
   * `messageId`: the message that hands the file, to open it from there. A copy read for another message is the file
   * only when that computer's content hash says so; without one it is read again, since the bot may have handed other
   * bytes of the same size and first page at the same place since.
   */
  async fetch(node: NodeId, botId: string, ref: string, signal?: AbortSignal, hash?: string, width?: number, messageId?: string): Promise<RemoteBotFile> {
    if (!isBotFileRef(ref)) throw new DomainRpcError('invalid_params', 'path is not a file of the bot.')
    if (width !== undefined) {
      const drawn = thumbnailWidth(width)
      const place = this.placeOf(node, botId, `${ref}\n@${drawn}`)
      const known = this.loading.get(place)
      // A read under way for other bytes (the file written again since) is not this one's answer: this one follows it.
      const same = known && this.loadingAs.get(place) === hash
      // Its bot or computer dropped while it waited its turn: nothing is read, so nothing comes back.
      const asked = this.stamp(node, botId)
      const load = () => this.stamp(node, botId) !== asked ? Promise.reject(dropped()) : this.loadThumb(node, botId, ref, place, signal, hash, drawn)
      const work = same ? known : (known ? known.then(load, load) : load()).finally(() => {
        if (this.loading.get(place) !== work) return
        this.loading.delete(place)
        this.loadingAs.delete(place)
      }) as Promise<RemoteBotFile | undefined>
      if (!same) {
        this.loading.set(place, work as Promise<RemoteBotFile>)
        if (hash === undefined) this.loadingAs.delete(place)
        else this.loadingAs.set(place, hash)
      }
      const thumb = await work
      if (thumb) return thumb
    }
    const place = this.placeOf(node, botId, ref)
    // A file just sent is being copied in: it is the copy.
    await this.seeding.get(place)
    // A read that names no message joins the one running, as it always did; one for a message joins one for the same
    // message, and otherwise takes its turn after the reads of this place asked before it.
    const active = this.loading.get(place)
    // Joined only when it was asked for the same bytes: one for others (the file written again since) takes its turn.
    if (messageId === undefined && active && this.loadingAs.get(place) === hash) return active
    const forMessages = this.forMessages.get(place)
    const same = messageId === undefined ? undefined : forMessages?.get(messageId)
    if (same) return same
    const stamp = this.stamp(node, botId)
    const start = (): Promise<RemoteBotFile> => {
      // Its bot or computer was dropped while it waited: nothing is read, so nothing comes back.
      if (this.stamp(node, botId) !== stamp) return Promise.reject(dropped())
      const run = this.load(node, botId, ref, place, signal, hash, messageId).finally(() => {
        if (this.loading.get(place) !== run) return
        this.loading.delete(place)
        this.loadingAs.delete(place)
      })
      this.loading.set(place, run)
      if (hash === undefined) this.loadingAs.delete(place)
      else this.loadingAs.set(place, hash)
      return run
    }
    const queued = this.turns.get(place)
    const work = queued ? queued.then(start) : start()
    const turn = work.then(() => undefined, () => undefined)
    this.turns.set(place, turn)
    void turn.then(() => {
      if (this.turns.get(place) === turn) this.turns.delete(place)
    })
    if (messageId !== undefined) {
      const asked = forMessages ?? new Map<string, Promise<RemoteBotFile>>()
      asked.set(messageId, work)
      this.forMessages.set(place, asked)
      void turn.then(() => {
        if (asked.get(messageId) === work) asked.delete(messageId)
        if (!asked.size && this.forMessages.get(place) === asked) this.forMessages.delete(place)
      })
    }
    return work
  }

  /**
   * A file this computer just sent the bot, kept as the copy of the place it got there, so it shows without being read
   * back. Copied in the background; best effort.
   */
  seed(node: NodeId, botId: string, ref: string, name: string, from: string): Promise<void> {
    if (!isBotFileRef(ref) || isSvgName(name)) return Promise.resolve()
    const stamp = this.stamp(node, botId)
    const place = this.placeOf(node, botId, ref)
    const before = [this.turns.get(place), this.seeding.get(place)]
    const work = (async () => {
      // One copy into a place at a time: a read of it, or a copy, begun before finishes first.
      await Promise.all(before)
      if (this.stamp(node, botId) !== stamp) return
      try {
        await mkdir(place, { recursive: true, mode: 0o700 })
        const temp = join(place, `${this.temp}${randomUUID()}`)
        await copyFile(from, temp)
        // Whatever message the bytes there were read for, these are others.
        await this.attribute(node, botId, stamp, place, undefined, true)
        await this.settle(node, botId, stamp, place, temp, attachmentFileName(name))
        await this.attribute(node, botId, stamp, place, SEEDED)
      } catch {
        // Read from the bot's computer when it is shown.
      }
    })()
    this.seeding.set(place, work)
    void work.finally(() => {
      if (this.seeding.get(place) === work) this.seeding.delete(place)
    })
    return work
  }

  /**
   * Makes the copy written at `temp` the copy of `place`, unless its bot was dropped meanwhile (then nothing stays),
   * and keeps the copies within their limits.
   */
  private async settle(node: string, botId: string, stamp: string, place: string, temp: string, name: string): Promise<RemoteBotFile> {
    if (this.stamp(node, botId) !== stamp) {
      await rm(place, { recursive: true, force: true })
      throw dropped()
    }
    const target = join(place, name)
    // One file per place: an older copy under another name goes.
    for (const entry of await readdir(place)) if (entry !== basename(temp)) await rm(join(place, entry), { force: true, recursive: true })
    await rename(temp, target)
    const gone = async (): Promise<never> => {
      await rm(place, { recursive: true, force: true })
      throw dropped()
    }
    if (this.stamp(node, botId) !== stamp) return gone()
    const size = (await stat(target)).size
    const kept = await this.kept()
    // Dropped while it was listed: no entry, and no path to a copy that went.
    if (this.stamp(node, botId) !== stamp) return gone()
    kept.set(place, { size, used: this.now() })
    await this.trim(place)
    return { path: target, name, size }
  }

  /** The copies kept here, listed from the disk once; copies left half written go. */
  private kept(): Promise<Map<string, Kept>> {
    this.listed ??= (async () => {
      const kept = new Map<string, Kept>()
      const list = async (folder: string): Promise<string[]> => readdir(folder).catch(() => [])
      for (const node of await list(this.options.folder)) {
        for (const botId of await list(join(this.options.folder, node))) {
          for (const hash of await list(join(this.options.folder, node, botId))) {
            const place = join(this.options.folder, node, botId, hash)
            for (const entry of await list(place)) {
              const path = join(place, entry)
              if (entry.startsWith(TEMP)) {
                // Half written by an earlier run; this run's are being written now.
                if (!entry.startsWith(this.temp)) await rm(path, { force: true }).catch(() => undefined)
                continue
              }
              const found = await stat(path).catch(() => undefined)
              if (found?.isFile()) kept.set(place, { size: found.size, used: found.mtimeMs })
            }
          }
        }
      }
      return kept
    })()
    return this.listed
  }

  /** The least recently shown copies go until the rest fit; `keep` (just written) and copies being read or copied in stay. */
  private async trim(keep: string): Promise<void> {
    const kept = await this.kept()
    const maxBytes = this.options.maxBytes ?? REMOTE_BOT_FILES_BYTES
    const maxFiles = this.options.maxFiles ?? REMOTE_BOT_FILES_COUNT
    let bytes = [...kept.values()].reduce((sum, entry) => sum + entry.size, 0)
    const oldest = [...kept.entries()].sort((a, b) => a[1].used - b[1].used)
    for (const [place, entry] of oldest) {
      if (bytes <= maxBytes && kept.size <= maxFiles) break
      if (place === keep || this.loading.has(place) || this.turns.has(place) || this.seeding.has(place) || this.settling.has(place)) continue
      kept.delete(place)
      bytes -= entry.size
      await rm(place, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** The copy at `place`, if there is one. */
  private async copyAt(place: string): Promise<string | undefined> {
    try {
      const name = (await readdir(place)).find((entry) => !entry.startsWith(TEMP))
      return name ? join(place, name) : undefined
    } catch {
      return undefined
    }
  }

  /** Runs `work` on `place` after the work on it begun before, so two never move a copy into it at once. */
  private async exclusive<T>(place: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.settling.get(place) ?? Promise.resolve()).then(work)
    const tail = mine.then(() => undefined, () => undefined)
    this.settling.set(place, tail)
    try {
      return await mine
    } finally {
      if (this.settling.get(place) === tail) this.settling.delete(place)
    }
  }

  /** A copy shown: it goes last when copies must go. */
  private async shown(place: string, path: string, size: number): Promise<RemoteBotFile> {
    const at = this.now()
    ;(await this.kept()).set(place, { size, used: at })
    void utimes(path, at / 1000, at / 1000).catch(() => undefined)
    return { path, name: basename(path), size }
  }

  private async load(node: NodeId, botId: string, ref: string, place: string, given?: AbortSignal, expected?: string, messageId?: string): Promise<RemoteBotFile> {
    const stamp = this.stamp(node, botId)
    const run = { node, botId, stop: new AbortController() }
    this.running.add(run)
    const signal = given ? AbortSignal.any([given, run.stop.signal]) : run.stop.signal
    try {
      const kept = await this.copyAt(place)
      if (kept && !this.options.enabled()) return { ...(await this.shown(place, kept, (await stat(kept)).size)), kept: true }
      // The message names these bytes, and the copy here has them: nothing to ask.
      if (kept && expected && (await this.hashOf(kept)) === expected) {
        await this.attribute(node, botId, stamp, place, messageId)
        return await this.shown(place, kept, (await stat(kept)).size)
      }
      // A newer computer says what the picture is on its first page, by its hash among the rest.
      const describe = (await this.options.pictures?.(node).catch(() => false)) === true
      const release = await this.reads.enter(node, signal)
      try {
        let first: RemoteFilePage
        try {
          first = await this.page(node, botId, ref, 0, signal, describe ? { describe: true } : undefined)
        } catch (error) {
          if (this.stamp(node, botId) !== stamp) throw dropped()
          // The computer can't be reached or did not answer: the copy here still shows. A refusal (the bot lost, the file
          // gone) does not.
          const code = error instanceof DomainRpcError ? error.code : undefined
          if (kept && (isUnreachedCode(code) || code === 'deadline_exceeded')) return { ...(await this.shown(place, kept, (await stat(kept)).size)), kept: true }
          throw error
        }
        const head = Buffer.from(first.dataB64, 'base64')
        if (isSvgName(first.name) || looksLikeSvg(head, head.length === first.size)) throw new DomainRpcError('conflict', 'SVG files don’t open on another device.')
        // A picture is one by its bytes, whatever its name or the other computer says.
        if (remoteFileType(first.name).image && !sniffImage(head)) throw new DomainRpcError('conflict', 'This picture can’t be shown here.')
        const info = first.image ? asPictureInfo(first.info) : undefined
        // The copy here is the file there now: the same bytes by the hash that computer gives, or, when it gives none (a
        // file that is not a picture, or an older computer), the same size and first page of a copy read for this message.
        // One read for another message is read again.
        const current = kept && (info?.hash ? (await this.hashOf(kept)) === info.hash : (await this.handedAs(node, botId, place, messageId)) && (await this.same(kept, first.size, head)))
        if (kept && current) {
          await this.attribute(node, botId, stamp, place, messageId)
          return { ...(await this.shown(place, kept, first.size)), ...(info ? { info } : {}) }
        }
        if (this.stamp(node, botId) !== stamp) throw dropped()
        await mkdir(place, { recursive: true, mode: 0o700 })
        const temp = join(place, `${this.temp}${randomUUID()}`)
        const handle = await open(temp, 'w', 0o600)
        const digest = createHash('sha256')
        try {
          await handle.write(head, 0, head.length, 0)
          digest.update(head)
          await this.rest(first, head.length, async (bytes, offset) => {
            await handle.write(bytes, 0, bytes.length, offset)
            digest.update(bytes)
          }, (offset) => this.page(node, botId, ref, offset, signal))
        } catch (error) {
          await handle.close()
          await rm(temp, { force: true })
          throw error
        }
        await handle.close()
        // Whatever message the bytes there were read for, these are others: that goes before they do, so a stop between
        // the two never leaves a message's mark on bytes not read for it.
        try {
          await this.attribute(node, botId, stamp, place, undefined, true)
        } catch (error) {
          await rm(temp, { force: true })
          throw error
        }
        const copy = await this.settle(node, botId, stamp, place, temp, attachmentFileName(first.name))
        const written = await stat(copy.path).catch(() => undefined)
        if (written) this.remember(copy.path, `${written.size}:${written.mtimeMs}`, digest.digest('hex'))
        await this.attribute(node, botId, stamp, place, messageId)
        return { ...copy, ...(info ? { info } : {}) }
      } finally {
        release()
      }
    } catch (error) {
      // Its bot or computer was dropped, which stops the read wherever it is, also before it asked anything.
      throw run.stop.signal.aborted ? dropped() : error
    } finally {
      this.running.delete(run)
    }
  }

  /**
   * The pages of a file after its first (`first`, `step` bytes long), several asked for at once (`pagesAtOnce`) and
   * handed to `write` in order. Each must be the page asked for, of the same file: one that is not (the file changed
   * while it was read) stops the read.
   */
  private async rest<P extends { size: number; offset: number; dataB64: string }>(first: P, step: number, write: (bytes: Buffer, offset: number) => Promise<void>, get: (offset: number) => Promise<P>, same: (page: P) => boolean = () => true): Promise<void> {
    if (step >= first.size) {
      if (step !== first.size) throw unreadable()
      return
    }
    if (!step) throw unreadable()
    const offsets: number[] = []
    for (let offset = step; offset < first.size; offset += step) offsets.push(offset)
    const atOnce = Math.max(1, this.options.pagesAtOnce ?? REMOTE_BOT_FILE_PAGES_AT_ONCE)
    const asked: Array<Promise<P>> = []
    const request = (index: number) => {
      const page = get(offsets[index]!)
      // Read in order below: a page still on its way when an earlier one failed is never waited for.
      page.catch(() => undefined)
      asked[index] = page
    }
    for (let index = 0; index < Math.min(atOnce, offsets.length); index++) request(index)
    for (let index = 0; index < offsets.length; index++) {
      const offset = offsets[index]!
      const page = await asked[index]!
      if (index + atOnce < offsets.length) request(index + atOnce)
      // The file changed while it was read: read again on the next look.
      if (page.size !== first.size || page.offset !== offset || !same(page)) throw new DomainRpcError('conflict', 'The file changed while it was read. Try again.')
      const bytes = Buffer.from(page.dataB64, 'base64')
      if (bytes.length !== Math.min(step, first.size - offset)) throw unreadable()
      await write(bytes, offset)
    }
  }

  private remember(path: string, stamp: string, hash: string): void {
    this.hashes.delete(path)
    this.hashes.set(path, { stamp, hash })
    // As many as there are copies, at most: the oldest go.
    while (this.hashes.size > (this.options.maxFiles ?? REMOTE_BOT_FILES_COUNT)) this.hashes.delete(this.hashes.keys().next().value!)
  }

  /** The content hash of the copy at `path`, read from its bytes once per version. */
  private async hashOf(path: string): Promise<string | undefined> {
    try {
      const file = await stat(path)
      const stamp = `${file.size}:${file.mtimeMs}`
      const known = this.hashes.get(path)
      if (known?.stamp === stamp) return known.hash
      const digest = createHash('sha256')
      await new Promise<void>((resolve, reject) => {
        createReadStream(path).on('data', (chunk) => digest.update(chunk)).on('end', resolve).on('error', reject)
      })
      const hash = digest.digest('hex')
      this.remember(path, stamp, hash)
      return hash
    } catch {
      return undefined
    }
  }

  /**
   * The copy of `ref` drawn `width` wide (`fetch`), read from the bot's computer in pages of the drawing when there is
   * none here for the original the message names; undefined when that computer draws none (an older one, a picture
   * that moves or is small already), and the file itself is read instead. Kept, dropped and limited as the copies are.
   */
  private async loadThumb(node: NodeId, botId: string, ref: string, place: string, given: AbortSignal | undefined, expected: string | undefined, width: number): Promise<RemoteBotFile | undefined> {
    const stamp = this.stamp(node, botId)
    const run = { node, botId, stop: new AbortController() }
    this.running.add(run)
    const signal = given ? AbortSignal.any([given, run.stop.signal]) : run.stop.signal
    const drawnFrom = (path: string | undefined) => (path ? /-([0-9a-f]{16})\.webp$/.exec(basename(path))?.[1] : undefined)
    try {
      const kept = await this.copyAt(place)
      const keptOf = drawnFrom(kept)
      // Drawn from the bytes the message names, or Bridge off: nothing to ask, not even whether that computer draws
      // (it may be away).
      if (kept && expected && keptOf === expected.slice(0, 16)) return await this.shown(place, kept, (await stat(kept)).size)
      if (kept && !this.options.enabled()) return { ...(await this.shown(place, kept, (await stat(kept)).size)), kept: true }
      let draws: boolean
      try {
        draws = (await this.options.pictures?.(node)) === true
      } catch (error) {
        // That computer can't be reached to say whether it draws: a drawing kept here shows, unless the message names other
        // bytes. Any other failure reads the file itself, which says what went wrong.
        const code = (error as { code?: unknown } | null)?.code
        if (kept && !expected && (isUnreachedCode(code) || code === 'deadline_exceeded')) return { ...(await this.shown(place, kept, (await stat(kept)).size)), kept: true }
        draws = false
      }
      if (!draws) return undefined
      const release = await this.reads.enter(node, signal)
      try {
        const ask: RemoteFileAsk = { width, describe: true }
        let first: RemoteFilePage
        try {
          first = await this.page(node, botId, ref, 0, signal, ask)
        } catch (error) {
          if (this.stamp(node, botId) !== stamp) throw dropped()
          const code = error instanceof DomainRpcError ? error.code : undefined
          if (kept && (isUnreachedCode(code) || code === 'deadline_exceeded')) return { ...(await this.shown(place, kept, (await stat(kept)).size)), kept: true }
          throw error
        }
        const thumb = first.thumb as { width?: unknown; height?: unknown; of?: unknown } | undefined
        const of = typeof thumb?.of === 'string' && /^[0-9a-f]{64}$/.test(thumb.of) ? thumb.of : undefined
        const head = Buffer.from(first.dataB64, 'base64')
        // Not drawn smaller: the file itself is read.
        if (!of || pictureInfoOfBytes(head)?.mimeType !== 'image/webp') return undefined
        const info = asPictureInfo(first.info)
        if (kept && keptOf === of.slice(0, 16)) return { ...(await this.shown(place, kept, first.size)), ...(info ? { info } : {}) }
        if (this.stamp(node, botId) !== stamp) throw dropped()
        await mkdir(place, { recursive: true, mode: 0o700 })
        const temp = join(place, `${this.temp}${randomUUID()}`)
        const handle = await open(temp, 'w', 0o600)
        try {
          await handle.write(head, 0, head.length, 0)
          await this.rest(first, head.length, async (bytes, offset) => {
            await handle.write(bytes, 0, bytes.length, offset)
          }, (offset) => this.page(node, botId, ref, offset, signal, { width }), (page) => (page.thumb as { of?: unknown } | undefined)?.of === of)
        } catch (error) {
          await handle.close()
          await rm(temp, { force: true })
          throw error
        }
        await handle.close()
        return { ...(await this.settle(node, botId, stamp, place, temp, `thumb-${width}-${of.slice(0, 16)}.webp`)), ...(info ? { info } : {}) }
      } finally {
        release()
      }
    } catch (error) {
      // Its bot or computer was dropped, which stops the read wherever it is, also before it asked anything.
      throw run.stop.signal.aborted ? dropped() : error
    } finally {
      this.running.delete(run)
    }
  }

  /**
   * A picture from the web that message `messageId` of the bot shows (`src`), kept here by its content hash, so a window
   * opened again, or this computer started again, shows it without asking the bot's computer. A copy here is that
   * message's picture only once the bot's computer handed it over for that message and address (it checks the message
   * shows it): that is remembered in the bot's folder here (`WEB_SHOWN`), and another message, another address, or a
   * hash (`hash`, as the message gives it now) other than the one remembered, asks the bot's computer again. What comes
   * is kept under the hash of its own bytes, so the bytes of a picture several messages show are kept once. `width`:
   * drawn that wide (`thumb-<width>-<hash>.webp`), when that computer draws one. Kept, dropped and limited as the files'
   * copies are.
   */
  async fetchWeb(node: NodeId, botId: string, messageId: string, src: string, hash: string | undefined, signal?: AbortSignal, width?: number): Promise<RemoteBotFile> {
    if (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) throw new DomainRpcError('invalid_params', 'hash is a SHA-256 in hex.')
    const address = webImageAddress(src)
    if (!address) throw new DomainRpcError('invalid_params', 'src is not a picture from the web.')
    const drawn = width === undefined ? undefined : thumbnailWidth(width)
    // One read at a time of a message's picture, as asked; never shared with another message or address.
    const key = this.placeOf(node, botId, `web-read\n${messageId}\n${address}\n${hash ?? ''}\n@${drawn ?? ''}`)
    const known = this.loading.get(key)
    if (known) return known
    const work = this.loadWeb(node, botId, messageId, src, address, hash, signal, drawn).finally(() => {
      if (this.loading.get(key) === work) this.loading.delete(key)
    })
    this.loading.set(key, work)
    return work
  }

  private webPlace(node: NodeId, botId: string, hash: string, width?: number): string {
    return this.placeOf(node, botId, `web\n${hash}${width ? `\n@${width}` : ''}`)
  }

  /** What the file `name` in the bot's folder here says (`WEB_SHOWN`, `READ_FOR`), read once: the values `valid` takes. */
  private recordOf(node: string, botId: string, name: string, valid: (value: string) => boolean): Promise<Map<string, string>> {
    const path = join(this.options.folder, node, botId, name)
    let known = this.records.get(path)
    if (!known) {
      known = readFile(path, 'utf8').then((text) => {
        const read = JSON.parse(text) as unknown
        const record = new Map<string, string>()
        if (read && typeof read === 'object') {
          for (const [entry, value] of Object.entries(read as Record<string, unknown>)) if (typeof value === 'string' && valid(value)) record.set(entry, value)
        }
        return record
      }, () => new Map<string, string>())
      this.records.set(path, known)
    }
    return known
  }

  /**
   * Remembers `value` for `entry` in the file `name` of the bot's folder here (undefined: forgets it); past `most`
   * entries, the oldest go. A write that fails leaves the file as it was, and it is read from the disk again next time;
   * `strict`: that failure is the caller's too.
   */
  private async note(node: string, botId: string, stamp: string, name: string, valid: (value: string) => boolean, most: number, entry: string, value: string | undefined, strict = false): Promise<void> {
    const record = await this.recordOf(node, botId, name, valid)
    if (this.stamp(node, botId) !== stamp) return
    if (value === undefined ? !record.has(entry) : record.get(entry) === value) return
    record.delete(entry)
    if (value !== undefined) record.set(entry, value)
    while (record.size > most) record.delete(record.keys().next().value!)
    const folder = join(this.options.folder, node, botId)
    const path = join(folder, name)
    const write = (this.recordWrites.get(path) ?? Promise.resolve()).then(async () => {
      if (this.stamp(node, botId) !== stamp) return
      const temp = join(folder, `${name}.${randomUUID()}`)
      try {
        await writeFile(temp, JSON.stringify(Object.fromEntries(record)), { mode: 0o600 })
        await rename(temp, path)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined)
        // What is kept here no longer says what the disk does: read it again.
        if (this.records.get(path) && (await this.records.get(path)) === record) this.records.delete(path)
        throw error
      }
    })
    const settled = write.catch(() => undefined)
    this.recordWrites.set(path, settled)
    await (strict ? write : settled)
  }

  /** What `WEB_SHOWN` in the bot's folder here says, read once. */
  private shownOf(node: string, botId: string): Promise<Map<string, string>> {
    return this.recordOf(node, botId, WEB_SHOWN, isHash)
  }

  /** Remembers that message `messageId`'s picture at `address` was handed over as the bytes with `hash`. */
  private noteShown(node: string, botId: string, stamp: string, messageId: string, address: string, hash: string): Promise<void> {
    return this.note(node, botId, stamp, WEB_SHOWN, isHash, WEB_SHOWN_KEPT, `${messageId}\n${address}`, hash)
  }

  /**
   * Whether the copy at `place` may be the file `messageId` hands, by its size and first page: when no message is named,
   * when the copy was read or checked for that message, or when this computer just sent it (`SEEDED`).
   */
  private async handedAs(node: string, botId: string, place: string, messageId: string | undefined): Promise<boolean> {
    if (messageId === undefined) return true
    const was = (await this.recordOf(node, botId, READ_FOR, isMessageId)).get(basename(place))
    return was === messageId || was === SEEDED
  }

  /**
   * Remembers that the copy at `place` was read or checked for `messageId` (or `SEEDED`). `strict`, with no message:
   * forgets which message it was read for, before other bytes take its place; a failure to write that stops them.
   * Otherwise, with none named, nothing changes.
   */
  private async attribute(node: string, botId: string, stamp: string, place: string, messageId: string | undefined, strict = false): Promise<void> {
    if (messageId === undefined && !strict) return
    await this.note(node, botId, stamp, READ_FOR, isMessageId, this.options.maxFiles ?? REMOTE_BOT_FILES_COUNT, basename(place), messageId, strict)
  }

  private async loadWeb(node: NodeId, botId: string, messageId: string, src: string, address: string, hash: string | undefined, given: AbortSignal | undefined, width: number | undefined): Promise<RemoteBotFile> {
    const stamp = this.stamp(node, botId)
    const run = { node, botId, stop: new AbortController() }
    this.running.add(run)
    const signal = given ? AbortSignal.any([given, run.stop.signal]) : run.stop.signal
    try {
      // The picture this message was handed over with before, when the message names no other now: a copy here of those
      // bytes is its picture, and nothing is asked.
      const before = (await this.shownOf(node, botId)).get(`${messageId}\n${address}`)
      const want = before && (!hash || before === hash) ? before : undefined
      if (want) {
        const drawnPlace = width ? this.webPlace(node, botId, want, width) : undefined
        const drawnCopy = drawnPlace ? await this.copyAt(drawnPlace) : undefined
        if (drawnPlace && drawnCopy && basename(drawnCopy) === `thumb-${width}-${want.slice(0, 16)}.webp`) return await this.shown(drawnPlace, drawnCopy, (await stat(drawnCopy)).size)
        // The picture itself (opened before, or one that computer does not draw smaller).
        const whole = this.webPlace(node, botId, want)
        const original = await this.copyAt(whole)
        if (original && (await this.hashOf(original)) === want) return await this.shown(whole, original, (await stat(original)).size)
      }
      const readWeb = this.options.readWeb
      if (!readWeb) throw new DomainRpcError('file_unavailable', 'This picture can’t be shown here.')
      const piece = async (offset: number): Promise<RemoteWebPiece> => {
        const answer = await readWeb(node, botId, messageId, src, offset, signal, width)
        const valid = !!answer && typeof answer.mime === 'string' && Number.isSafeInteger(answer.size) && Number.isSafeInteger(answer.offset) && typeof answer.dataB64 === 'string'
        if (!valid || answer.offset !== offset || answer.size < 0) throw unreadable()
        if (answer.size > REMOTE_BOT_FILE_BYTES) throw new DomainRpcError('too_large', 'This picture is too large to show here.')
        return answer
      }
      const release = await this.reads.enter(node, signal)
      try {
        const first = await piece(0)
        const head = Buffer.from(first.dataB64, 'base64')
        // A picture by its bytes (PNG, JPEG, GIF or WebP), whatever the other computer says; never an SVG.
        const mime = sniffImage(head)
        if (!mime || looksLikeSvg(head, head.length === first.size)) throw new DomainRpcError('conflict', 'This picture can’t be shown here.')
        const thumb = first.thumb as { of?: unknown } | undefined
        const of = typeof thumb?.of === 'string' && /^[0-9a-f]{64}$/.test(thumb.of) ? thumb.of : undefined
        if (of && mime !== 'image/webp') throw unreadable()
        const info = asPictureInfo(first.info)
        if (this.stamp(node, botId) !== stamp) throw dropped()
        // Written aside until its hash is known; no copy is kept there.
        const incoming = this.placeOf(node, botId, 'web-incoming')
        await mkdir(incoming, { recursive: true, mode: 0o700 })
        const temp = join(incoming, `${this.temp}${randomUUID()}`)
        const handle = await open(temp, 'w', 0o600)
        const digest = createHash('sha256')
        try {
          await handle.write(head, 0, head.length, 0)
          digest.update(head)
          await this.rest(first, head.length, async (bytes, offset) => {
            await handle.write(bytes, 0, bytes.length, offset)
            digest.update(bytes)
          }, piece, (next) => next.size === first.size && next.mime === first.mime && (next.thumb as { of?: unknown } | undefined)?.of === thumb?.of)
        } catch (error) {
          await handle.close()
          await rm(temp, { force: true })
          throw error
        }
        await handle.close()
        // Kept by what came: a drawing by the hash of the copy it was drawn from, the picture by the hash of its bytes,
        // whatever hash was asked (a message whose picture that computer fetched again since gets what it has now).
        const sum = digest.digest('hex')
        const target = of ? this.webPlace(node, botId, of, width) : this.webPlace(node, botId, sum)
        const name = of ? `thumb-${width}-${of.slice(0, 16)}.webp` : `web-${sum.slice(0, 16)}.${mime.slice('image/'.length).replace('jpeg', 'jpg')}`
        // Two messages showing the same picture may finish together: one moves its bytes in at a time, and one that
        // finds the same bytes there already uses them.
        const copy = await this.exclusive(target, async () => {
          const there = await this.copyAt(target)
          const same = there && (of ? basename(there) === name : (await this.hashOf(there)) === sum)
          if (there && same) {
            await rm(temp, { force: true })
            if (this.stamp(node, botId) !== stamp) throw dropped()
            return this.shown(target, there, (await stat(there)).size)
          }
          await mkdir(target, { recursive: true, mode: 0o700 })
          const at = join(target, basename(temp))
          await rename(temp, at)
          const settled = await this.settle(node, botId, stamp, target, at, name)
          if (!of) {
            const written = await stat(settled.path).catch(() => undefined)
            if (written) this.remember(settled.path, `${written.size}:${written.mtimeMs}`, sum)
          }
          return settled
        }).catch(async (error: unknown) => {
          await rm(temp, { force: true }).catch(() => undefined)
          throw error
        })
        // That computer handed these bytes over for this message and address: a copy of them is its picture from now on.
        await this.noteShown(node, botId, stamp, messageId, address, of ?? sum)
        return { ...copy, ...(info ? { info } : {}) }
      } finally {
        release()
      }
    } catch (error) {
      // Its bot or computer was dropped, which stops the read wherever it is, also before it asked anything.
      throw run.stop.signal.aborted ? dropped() : error
    } finally {
      this.running.delete(run)
    }
  }

  private async page(node: NodeId, botId: string, ref: string, offset: number, signal?: AbortSignal, ask?: RemoteFileAsk): Promise<RemoteFilePage> {
    const page = await this.options.read(node, botId, ref, offset, signal, ask)
    if (!isPage(page) || page.offset !== offset || page.size < 0 || page.size > REMOTE_BOT_LARGE_FILE_BYTES) throw unreadable()
    return page
  }

  /** Whether the copy here is the file there now: the same size and the same first page. */
  private async same(path: string, size: number, head: Buffer): Promise<boolean> {
    try {
      const handle = await open(path, 'r')
      try {
        if ((await handle.stat()).size !== size) return false
        const mine = Buffer.alloc(head.length)
        await handle.read(mine, 0, mine.length, 0)
        return mine.equals(head)
      } finally {
        await handle.close()
      }
    } catch {
      return false
    }
  }

  /** Stops what is under way for the bots `matches` names, and forgets their copies. */
  private stop(matches: (node: string, botId: string) => boolean, under: string): void {
    for (const run of this.running) if (matches(run.node, run.botId)) run.stop.abort(dropped())
    for (const place of this.loading.keys()) if (place.startsWith(under)) this.loading.delete(place)
    for (const place of this.loadingAs.keys()) if (place.startsWith(under)) this.loadingAs.delete(place)
    for (const place of this.turns.keys()) if (place.startsWith(under)) this.turns.delete(place)
    for (const place of this.forMessages.keys()) if (place.startsWith(under)) this.forMessages.delete(place)
    for (const path of this.records.keys()) if (path.startsWith(under)) this.records.delete(path)
    void this.listed?.then((kept) => {
      for (const place of kept.keys()) if (place.startsWith(under)) kept.delete(place)
    })
  }

  /** The copies of bots lost here go; a read or copy under way for them writes nothing. */
  dropBots(node: NodeId, botIds: Iterable<string>): void {
    for (const botId of botIds) {
      const key = `${node}\n${botId}`
      this.drops.set(key, (this.drops.get(key) ?? 0) + 1)
      const folder = join(this.options.folder, node, botId)
      this.stop((runNode, runBot) => runNode === node && runBot === botId, folder + sep)
      rmSync(folder, { recursive: true, force: true })
    }
  }

  /** Every copy of a computer's bots goes; a read or copy under way for them writes nothing. */
  dropComputer(node: NodeId): void {
    this.drops.set(node, (this.drops.get(node) ?? 0) + 1)
    const folder = join(this.options.folder, node)
    this.stop((runNode) => runNode === node, folder + sep)
    rmSync(folder, { recursive: true, force: true })
  }

  /** Keeps the copies of the computers `keep` names; the rest go. */
  keepComputers(keep: (node: string) => boolean): void {
    if (!existsSync(this.options.folder)) return
    for (const node of readdirSync(this.options.folder)) if (!keep(node)) this.dropComputer(node as NodeId)
  }
}
