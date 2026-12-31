const FIRST_MS = 2_000
const LONGEST_MS = 60_000
/** Groups that fall silent within this time most likely have one server. Nothing tells which server a Group is on. */
const TOGETHER_MS = 60_000

/** Groups that fell silent together. One of them is asked at a time, each in its turn. */
type Outage = {
  since: number
  groupIds: string[]
  due: number
  /** The windows list their Groups again since one of these answered, and no list showed another one silent after that. */
  told: boolean
}

/**
 * The Groups whose server gives no answer, and the only timer that asks for them. A list shows such a Group as a row
 * that can't be opened, and nothing else would ask for it again.
 *
 * - The pauses follow how long it is silent: an eighth of that, between 2 seconds and a minute, and up to a quarter
 *   shorter so that not everybody asks at once. However many Groups fell silent together, one is asked per pause.
 * - The client does one request after the other. A server that lets it wait is asked less often, so that the other
 *   Groups don't wait for it.
 * - Any other request that gets an answer ends it as well (`answered`).
 * - One that answers and is silent again within a minute did not come back: its pauses go on where they were, and only
 *   this timer or a list can say again that it answers.
 */
export class SilentGroups {
  private outages: Outage[] = []
  private readonly returned = new Map<string, { since: number; at: number }>()
  private readonly doubted = new Set<string>()
  private timer?: NodeJS.Timeout
  private asking = false

  constructor(
    private readonly deps: {
      /** Whether the Group's server answers, also with a refusal. */
      ask(groupId: string): Promise<boolean>
      /** It answers again. `list`: the windows have to list their Groups. */
      back(groupId: string, list: boolean): void
    },
    private readonly random: () => number = Math.random
  ) {}

  private of(groupId: string) {
    return this.outages.find((outage) => outage.groupIds.includes(groupId))
  }

  /** `listed`: a list says so, and a window may show it. */
  lost(groupId: string, listed = false) {
    const known = this.of(groupId)
    if (known) {
      if (listed) known.told = false
      return
    }
    const now = Date.now()
    const before = this.returned.get(groupId)
    this.returned.delete(groupId)
    const again = !!before && now - before.at < TOGETHER_MS
    if (again) this.doubted.add(groupId)
    else this.doubted.delete(groupId)
    const since = again ? before.since : now
    const outage = this.outages.find((one) => (again ? one.since === since : now - one.since < TOGETHER_MS))
    if (outage) {
      outage.groupIds.push(groupId)
      if (listed) outage.told = false
    } else this.outages.push({ since, groupIds: [groupId], due: now + this.pause(since, 0), told: false })
    this.schedule()
  }

  /** A request for the Group got an answer. `sure`: this timer's own, or a list that has the Group. */
  answered(groupId: string, sure = false) {
    const outage = this.of(groupId)
    const doubted = this.doubted.has(groupId)
    if (!outage || (doubted && !sure)) return
    const list = !outage.told || doubted
    outage.told = true
    outage.groupIds = outage.groupIds.filter((id) => id !== groupId)
    this.outages = this.outages.filter((one) => one.groupIds.length)
    this.returned.set(groupId, { since: outage.since, at: Date.now() })
    this.schedule()
    this.deps.back(groupId, list)
  }

  clear() {
    clearTimeout(this.timer)
    this.outages = []
    this.returned.clear()
    this.doubted.clear()
  }

  /** `took`: how long the last one asked was waited for. */
  private pause(since: number, took: number) {
    const wanted = Math.max((Date.now() - since) / 8, FIRST_MS, took * 2)
    return Math.min(wanted, Math.max(LONGEST_MS, took * 10)) * (1 - this.random() / 4)
  }

  private schedule() {
    clearTimeout(this.timer)
    if (this.asking || !this.outages.length) return
    const next = this.outages.reduce((first, one) => (one.due < first.due ? one : first))
    this.timer = setTimeout(() => void this.next(next), Math.max(0, next.due - Date.now()))
    this.timer.unref?.()
  }

  private async next(outage: Outage) {
    const [groupId, ...others] = outage.groupIds as [string, ...string[]]
    outage.groupIds = [...others, groupId]
    this.asking = true
    const began = Date.now()
    const answers = await this.deps.ask(groupId).catch(() => false)
    this.asking = false
    outage.due = Date.now() + this.pause(outage.since, Date.now() - began)
    if (answers) this.answered(groupId, true)
    this.schedule()
  }
}
