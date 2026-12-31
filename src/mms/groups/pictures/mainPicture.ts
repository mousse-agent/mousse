import { createHash } from 'node:crypto'
import { GROUP_PICTURE_BYTES } from '../../../shared/groupPictures'
import type { EnginePlus } from '../../netEngine/plus'

/**
 * The picture of the Mousse ID that is signed in, as Groups have it. `mark` says whose it is without telling the Group
 * who that is. Without `picture` nobody chose one.
 */
export type MainPicture = { mark: string; picture?: string; url: string }

/** Every picture of a Mousse ID has the SHA-256 of its bytes for an address (mousse-plus `profile-api.md`). */
const ADDRESS = /\/v1\/avatars\/([0-9a-f]{64})\.webp$/
/** The picture Mousse ID shows for who never chose one. It can't say that nobody did. */
const NOT_CHOSEN = 'lilac'
const LOAD_MS = 20_000

const sha256 = (of: string | Uint8Array) => createHash('sha256').update(of).digest('hex')
/** The same on every device of that Mousse ID. `account`: its ID, in 32 hex digits. */
export const markOf = (account: string) => sha256('mousse-id-picture:' + account)

async function load(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(LOAD_MS) })
  if (!response.ok || !response.body) throw new Error('no picture')
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of response.body) {
    if ((size += part.length) > GROUP_PICTURE_BYTES) throw new Error('too large')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

export class MousseIdPicture {
  /** The address looked up last among the default pictures, and whether it is that of `NOT_CHOSEN`. */
  private looked?: { url: string; chosen: boolean }
  private loaded?: { picture: string; data: string }

  constructor(
    private readonly plus: Pick<EnginePlus, 'linked' | 'generation' | 'view' | 'refresh' | 'pictures'>,
    /** One request to the networking helper. */
    private readonly request: (op: string, fields: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) {}

  /** Changes when another account signs in, or nobody is signed in any more. */
  generation(): number {
    return this.plus.generation()
  }

  /** Undefined when nobody is signed in, or it can't be told. `now`: asks Mousse ID, and fails when that gives no answer. */
  async main(now = false): Promise<MainPicture | undefined> {
    const generation = this.plus.generation()
    if (!this.plus.linked()) return undefined
    if (now) await this.plus.refresh()
    const url = this.plus.view().plus?.profile?.avatarUrl
    const picture = url && ADDRESS.exec(url)?.[1]
    if (!picture) return undefined
    const { account } = await this.request('account.status', {})
    if (typeof account !== 'string' || !/^[0-9a-f]{32}$/.test(account)) return undefined
    if (this.looked?.url !== url)
      this.looked = { url, chosen: !(await this.plus.pictures()).some((one) => one.id === NOT_CHOSEN && one.url === url) }
    const { chosen } = this.looked
    if (generation !== this.plus.generation()) return undefined
    return { mark: markOf(account), url, ...(chosen ? { picture } : {}) }
  }

  /** Its bytes in base64, exactly as Mousse ID has them, so every device of this person puts the same into a Group. */
  async bytes({ picture, url }: { picture: string; url: string }): Promise<string> {
    if (this.loaded?.picture !== picture) {
      const bytes = await load(url)
      if (sha256(bytes) !== picture) throw new Error('another picture')
      this.loaded = { picture, data: bytes.toString('base64') }
    }
    return this.loaded.data
  }
}
