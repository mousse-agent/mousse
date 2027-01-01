import type { MessageVault } from '../messageVault'

/** So many pictures are kept, and so many of them in memory: those used last. */
export const KEPT_PICTURES = 2_000
const IN_MEMORY = 400
const INDEX = 'index'
/** New pictures come one after the other: the list of them goes to disk once for several. */
const WRITE_MS = 1_000

/** Puts it last. Past `most` the first ones go. */
function last<T>(all: Map<string, T>, key: string, value: T, most: number, gone: (key: string) => void = () => {}) {
  all.delete(key)
  all.set(key, value)
  while (all.size > most) {
    const first = all.keys().next().value!
    all.delete(first)
    gone(first)
  }
}

/**
 * The pictures of people in Groups, kept by their fingerprint, so that a channel shows faces at once when it is opened
 * again, also after a restart. Encrypted like the messages (`MessageVault`), and without an OS vault in memory only.
 *
 * `GroupMessageCache` says whose they are and what goes: a picture that nobody in any of these Groups has any more, and
 * everything when another account signs in.
 */
export class KeptPictures {
  /** The Groups in which somebody has a picture, by its fingerprint. The one used last is at the end. */
  private named?: Map<string, ReadonlySet<string>>
  private readonly memory = new Map<string, string>()
  private writing?: NodeJS.Timeout

  constructor(
    private readonly vault: MessageVault,
    /** Whose Groups these are, as the vault knows them. Undefined while that is not known. */
    private readonly account: () => string | undefined
  ) {}

  get(groupId: string, picture: string): string | undefined {
    if (!this.list().get(picture)?.has(groupId)) return undefined
    const data = this.memory.get(picture) ?? this.vault.read(picture)
    if (data !== undefined) last(this.memory, picture, data, IN_MEMORY)
    return data
  }

  keep(groupId: string, picture: string, data: string): void {
    const list = this.list()
    const account = this.account()
    last(this.memory, picture, data, IN_MEMORY)
    last(list, picture, new Set([...(list.get(picture) ?? []), groupId]), KEPT_PICTURES, (old) => this.vault.delete(old))
    if (account !== undefined) this.vault.write(account, picture, data)
    this.save()
  }

  /** The people of that Group have these pictures now, and no others. */
  only(groupId: string, pictures: ReadonlySet<string>): void {
    this.each((picture, groups) => {
      if (pictures.has(picture) === groups.has(groupId)) return groups
      const now = new Set(groups)
      if (!now.delete(groupId)) now.add(groupId)
      return now
    })
  }

  /** This person is in these Groups, and in no others. */
  groups(ids: ReadonlySet<string>): void {
    this.each((_, groups) => ([...groups].every((id) => ids.has(id)) ? groups : new Set([...groups].filter((id) => ids.has(id)))))
  }

  /** Another account signed in, or out. What is on disk is read again if it is theirs. */
  changed(): void {
    clearTimeout(this.writing)
    this.writing = undefined
    this.named = undefined
    this.memory.clear()
  }

  /** Destroys what is kept for any account but this one. */
  claim(account: string): void {
    this.vault.claim(account)
  }

  wipe(): void {
    this.changed()
    this.vault.destroy()
  }

  /** Writes what waits for it now, as Mousse is about to stop. */
  flush(): void {
    if (!this.writing) return
    clearTimeout(this.writing)
    this.writing = undefined
    const account = this.account()
    if (account !== undefined) this.vault.write(account, INDEX, JSON.stringify([...this.list()].map(([picture, groups]) => [picture, ...groups])))
  }

  private each(change: (picture: string, groups: ReadonlySet<string>) => ReadonlySet<string>): void {
    const list = this.list()
    for (const [picture, groups] of [...list]) {
      const now = change(picture, groups)
      if (now === groups) continue
      this.save()
      if (now.size) {
        list.set(picture, now)
        continue
      }
      list.delete(picture)
      this.memory.delete(picture)
      this.vault.delete(picture)
    }
  }

  private save(): void {
    this.writing ??= setTimeout(() => this.flush(), WRITE_MS)
    this.writing.unref?.()
  }

  /** Read once. A file it does not name was written right before Mousse was cut short: it goes. */
  private list(): Map<string, ReadonlySet<string>> {
    if (this.named) return this.named
    const account = this.account()
    this.named = new Map()
    if (account === undefined || !this.vault.holds(account)) return this.named
    try {
      for (const [picture, ...groups] of JSON.parse(this.vault.read(INDEX) ?? '[]') as string[][]) this.named.set(picture!, new Set(groups))
    } catch {
      // They are read from their Groups again.
    }
    this.vault.only([INDEX, ...this.named.keys()])
    return this.named
  }
}
