import { createHash, randomUUID } from 'node:crypto'
import { GROUP_PICTURE_OPS, type GroupPictureCalls, type OwnGroupPicture } from '../../../shared/groupPictures'
import type { GroupSendGuard, GroupService } from '../GroupService'
import type { GroupMessageCache } from '../messageCache'
import { refusal } from '../sealedFolder'
import { validPictureRead, validPictureSet } from '../validation'
import type { MainPicture, MousseIdPicture } from './mousseIdPicture'

/** What a Group says of this person's own picture. */
type Own = { groupId: string; revision: string; picture?: string; follows?: string }
type Put = { data: string; follows?: string } | null

/** After something changed. What is on screen is read first, and several changes are looked at together. */
const PAUSE_MS = 3_000
/** So often a Group that changed meanwhile is read and asked again. */
const TRIES = 5
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

/** Whether the picture there is to become that of the Mousse ID. One chosen for that Group, or that follows another Mousse ID, stays. */
function isBehind(own: Own, main: MainPicture): boolean {
  if (own.picture !== undefined && own.follows !== main.mark) return false
  return own.picture !== main.picture
}

/**
 * The pictures of people in this profile's Groups.
 *
 * - One that is not kept here is read from its Group, one after the other and behind everything else the Group's client
 *   is asked (`Session.advance`): no message waits for more than one of them.
 * - This person's own is that of their Mousse ID in every Group, unless they chose another one there. Each of their
 *   devices sees to that by itself, and none undoes what another did: a device only changes the state it just read, and
 *   only from what Mousse ID says then. It never answers a change of the Group's picture.
 */
export class GroupPictures {
  private line: Promise<unknown> = Promise.resolve()
  private readonly reading = new Map<string, Promise<string>>()
  /** The Groups that have the Mousse ID's picture as it is now, or are to be left alone. */
  private done = new Set<string>()
  /** A Group was listed since Mousse started. Before that nobody needs the Groups client, and it is not started for this. */
  private met = false
  private due = false
  private running = false
  /** It reads the list itself, and looks at all of them. */
  private listing = false
  private timer?: NodeJS.Timeout
  private closed = false
  /** Mousse ID could not say enough: tried again once it says more. */
  waitsForId = false

  constructor(
    private readonly groups: Pick<GroupService, 'call' | 'managed' | 'listed' | 'clientInstalled'>,
    private readonly cache: Pick<GroupMessageCache, 'picture' | 'keepPicture'>,
    private readonly id: MousseIdPicture,
    private readonly pauseMs = PAUSE_MS
  ) {}

  async read({ groupId, memberId, picture }: GroupPictureCalls['groups.pictures.read'][0]): Promise<{ data: string }> {
    const kept = this.cache.picture(groupId, picture)
    if (kept !== undefined) return { data: kept }
    const at = groupId + picture
    let reading = this.reading.get(at)
    if (!reading) {
      reading = this.line.then(async () => {
        const read: unknown = await this.groups.managed('groups.picture.read', { groupId, memberId, picture }, this.guard())
        if (!validPictureRead(read) || createHash('sha256').update(Buffer.from(read.data, 'base64')).digest('hex') !== picture) throw refusal('unavailable')
        this.cache.keepPicture(groupId, picture, read.data)
        return read.data
      })
      this.reading.set(at, reading)
      this.line = reading.catch(() => undefined).then(() => this.reading.delete(at))
    }
    return { data: await reading }
  }

  async main(): Promise<GroupPictureCalls['groups.pictures.main'][1]> {
    if (!(await this.takes())) throw refusal('unsupported')
    const main = await this.id.main().catch(() => undefined)
    if (!main?.picture) return { mark: null }
    const data = await this.id.bytes({ picture: main.picture, url: main.url }).catch(() => undefined)
    return { mark: main.mark, ...(data === undefined ? {} : { data }) }
  }

  /** What this person pressed, whatever is there now. */
  async choose({ groupId, picture }: GroupPictureCalls['groups.pictures.choose'][0]): Promise<GroupPictureCalls['groups.pictures.choose'][1]> {
    const guard = this.guard()
    for (let tries = 1; ; tries++) {
      const own = await this.own(groupId)
      try {
        return await this.put(own, await this.wanted(picture), guard)
      } catch (error) {
        if (codeOf(error) !== 'stale_revision' || tries === TRIES) throw error
      }
    }
  }

  /** For the account that is signed in now, and no other. */
  private guard(): GroupSendGuard {
    const generation = this.id.generation()
    return { still: () => !this.closed && generation === this.id.generation() }
  }

  private async wanted(wanted: OwnGroupPicture): Promise<Put> {
    if (wanted === 'none') return null
    if (wanted !== 'main') return { data: wanted.data }
    const main = await this.id.main(true).catch(() => undefined)
    if (!main) throw refusal('unreachable')
    return this.ofId(main)
  }

  private async ofId(main: MainPicture): Promise<Put> {
    const { mark, picture, url } = main
    if (picture === undefined) return null
    const data = await this.id.bytes({ picture, url }).catch(() => {
      throw refusal('unreachable')
    })
    return { data, follows: mark }
  }

  /** The Mousse ID has another picture, or it is another Mousse ID: every Group is looked at. */
  again(): void {
    // A round that is under way goes by the picture from before, and says so of the old set.
    this.done = new Set()
    this.wake()
  }

  /** There may be Groups that were not looked at: new ones, or some that did not answer. */
  wake(): void {
    if (this.closed || !this.met) return
    this.due = true
    if (this.running) return
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.running = true
      void this.follow()
        .catch(() => undefined)
        .then(() => {
          this.running = false
          if (this.due) this.wake()
        })
    }, this.pauseMs)
    this.timer.unref?.()
  }

  /** The server listed this Group for this person. */
  listed(groupId: string): void {
    this.met = true
    if (!this.listing && !this.done.has(groupId)) this.wake()
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
  }

  private async follow(): Promise<void> {
    this.due = false
    const { done } = this
    const known = await this.id.main().catch(() => undefined)
    this.waitsForId = !known
    if (!known || !this.groups.clientInstalled() || !(await this.takes())) return
    const guard = this.guard()
    this.listing = true
    let rest = (await this.mine().finally(() => (this.listing = false))).filter((groupId) => !done.has(groupId))
    for (let tries = 0; rest.length && tries < TRIES && guard.still(); tries++) {
      const behind: Own[] = []
      for (const groupId of rest) {
        const own = await this.own(groupId).catch(() => undefined)
        if (!own) continue
        if (!isBehind(own, known)) done.add(groupId)
        else if (await this.takes(groupId)) behind.push(own)
      }
      rest = []
      if (!behind.length) return
      // Asked after the Groups were read: another device can have changed both since this one last heard of it.
      const main = await this.id.main(true).catch(() => undefined)
      this.waitsForId = !main
      if (!main || !guard.still()) return
      const put = behind.some((own) => isBehind(own, main)) ? await this.ofId(main) : null
      for (const own of behind) {
        const code = !isBehind(own, main) ? undefined : await this.put(own, put, guard).then(() => undefined, (error: unknown) => codeOf(error) ?? 'unavailable')
        if (code === 'stale_revision') rest.push(own.groupId)
        // It would refuse this picture again.
        else if (code === undefined || code === 'limit' || code === 'invalid_request') done.add(own.groupId)
      }
    }
  }

  /** Whether the client knows pictures, and that Group's server is as new as they are: it can do nothing with messages before that. */
  private async takes(groupId?: string): Promise<boolean> {
    if (groupId === undefined) {
      const ops = await this.groups.listed()
      return GROUP_PICTURE_OPS.every((op) => ops.includes(op))
    }
    const { methods } = await this.groups.managed('groups.features', { groupId }).catch(() => ({ methods: [] as unknown }))
    return Array.isArray(methods) && methods.includes('groups.messages.get')
  }

  private async mine(): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.groups.call('groups.list', cursor === undefined ? {} : { cursor })
      for (const { groupId, discovered, unreachable } of page.groups) if (!discovered && !unreachable) ids.push(groupId)
      cursor = page.next
    } while (cursor !== undefined)
    return ids
  }

  private async own(groupId: string): Promise<Own> {
    const { revision, myMemberId, members } = await this.groups.call('groups.info', { groupId })
    const { picture, follows } = members.find((m) => m.memberId === myMemberId) ?? {}
    return { groupId, revision, picture, follows }
  }

  private async put({ groupId, revision }: Own, picture: Put, guard: GroupSendGuard): Promise<{ revision: string; picture: string | null }> {
    const set: unknown = await this.groups.managed('groups.picture.set', { groupId, opId: randomUUID(), expectedRevision: revision, picture }, guard)
    if (!validPictureSet(set) || (set.picture === null) !== (picture === null)) throw refusal('unavailable')
    if (picture && set.picture) this.cache.keepPicture(groupId, set.picture, picture.data)
    return set
  }
}
