import { randomBytes } from 'node:crypto'
import type { GroupPermissionEvent, PhoneBotReview, PhoneBotState } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { digest } from '../abilities/inputs'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'
import type { phoneAuthority, phoneJournal } from './phoneAuthority'

export const reviewMethods = ['groups.phone.review.list', 'groups.phone.review.confirm', 'groups.phone.review.end'] as const
type Sheet = Pick<PhoneBotReview, 'phone' | 'botName' | 'input' | 'skills'>
type Local = {
  auth: ReturnType<typeof phoneAuthority>
  journal: ReturnType<typeof phoneJournal>
  lifetime: AbortSignal
  /** Rebuild the signed add only from the original verified snapshot, after local system consent. */
  confirm(sheet: Sheet, opId: string, digest: string): Promise<PhoneBotState>
}
type Entry = {
  local: Local
  opId: string
  review: PhoneBotReview
  remove: () => void
  busy?: Promise<PhoneBotState>
  cleanup?: ReturnType<typeof setTimeout>
}

function unavailable(): never {
  throw new DomainRpcError('not_available', 'Phone review unavailable.')
}

/** Per-profile window handoffs. Only the native journal can settle an operation. */
export class PhoneReviews {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<(event: GroupPermissionEvent) => void>()

  active(groupId?: string) {
    for (const entry of this.entries.values()) {
      if (groupId && entry.review.groupId !== groupId) continue
      try { this.current(entry) } catch { continue }
      return true
    }
    return false
  }

  subscribe(tell: (event: GroupPermissionEvent) => void) {
    this.listeners.add(tell)
    return () => { this.listeners.delete(tell) }
  }

  private changed(groupId: string, what: 'phone' | 'rights' = 'phone') {
    for (const tell of this.listeners) tell({ groupId, reason: 'permissions', what })
  }

  private current(entry: Entry) {
    if (this.entries.get(entry.review.reviewId) !== entry || entry.local.lifetime.aborted) unavailable()
    try { entry.local.auth.check() } catch {
      entry.remove()
      unavailable()
    }
  }

  async offer(local: Local, opId: string, original: Sheet): Promise<PhoneBotState> {
    const { auth, lifetime, journal } = local
    const sheet = structuredClone(original)
    const { groupId, mousseBotId } = sheet.input
    if (groupId !== auth.groupId || lifetime.aborted || Object.hasOwn(sheet.input, 'opId') ||
        !validPermissionInput('groups.personal.add', { ...sheet.input, opId })) unavailable()
    // A request may reserve a slot only when the local sheet covers the exact selection.
    const selected = new Set(sheet.input.skills)
    if (sheet.skills.length !== selected.size || sheet.skills.some(skill =>
      !selected.delete(skill.id) || ![skill.name, skill.version, skill.text].every(
        value => typeof value === 'string' && value.trim().length > 0))) unavailable()
    const hash = digest({ binding: auth.binding, opId, sheet })
    const result = await journal.reserve(opId, mousseBotId, hash)
    auth.check()
    if (lifetime.aborted) unavailable()
    if (result.state !== 'confirm_on_computer' || !result.expires) return result
    for (const entry of this.entries.values()) {
      if (entry.local.auth.binding !== auth.binding || entry.opId !== opId) continue
      this.current(entry)
      if (entry.review.digest !== hash) unavailable()
      return structuredClone(entry.review.now)
    }
    const reviewId = randomBytes(16).toString('hex')
    const review: PhoneBotReview = { ...sheet, groupId, reviewId, digest: hash, expires: result.expires,
      now: { state: 'confirm_on_computer' } }
    const remove = () => {
      lifetime.removeEventListener('abort', remove)
      clearTimeout(this.entries.get(reviewId)?.cleanup)
      const terminal = !!this.entries.get(reviewId)?.cleanup
      if (this.entries.delete(reviewId)) this.changed(groupId, terminal && !lifetime.aborted ? 'phone' : 'rights')
    }
    lifetime.addEventListener('abort', remove, { once: true })
    this.entries.set(reviewId, { local, opId, review, remove })
    this.changed(groupId)
    return { state: 'confirm_on_computer' }
  }

  private record(entry: Entry, state: PhoneBotState) {
    entry.review.now = state
    if (state.state === 'added' || state.state === 'refused') {
      // Keep the result briefly for an open sheet. The journal owns later recovery.
      entry.cleanup = setTimeout(entry.remove, 30000)
      entry.cleanup.unref()
    }
  }

  private async decide(groupId: string, reviewId: string, hash?: string): Promise<PhoneBotState> {
    const entry = this.entries.get(reviewId)
    if (!entry || entry.review.groupId !== groupId || (hash !== undefined && hash !== entry.review.digest)) unavailable()
    this.current(entry)
    const { local, review, opId } = entry
    if (entry.busy) return entry.busy
    if (review.now.state !== 'confirm_on_computer') return structuredClone(review.now)
    review.now = { state: 'adding' }
    const work = async (): Promise<PhoneBotState> => {
      let answer: PhoneBotState
      try {
        if (Date.now() >= review.expires) answer = await local.journal.end(opId, 'expired')
        else if (hash === undefined) answer = await local.journal.end(opId, 'declined')
        else {
          const { phone, botName, input, skills } = review
          answer = await local.confirm(structuredClone({ phone, botName, input, skills }), opId, hash)
        }
      } catch {
        answer = { state: 'unknown' }
      }
      this.current(entry)
      this.record(entry, answer)
      this.changed(groupId)
      return structuredClone(answer)
    }
    entry.busy = work()
    try { return await entry.busy } finally { entry.busy = undefined }
  }

  readonly handlers: Required<Pick<GroupPermissionHandlers, typeof reviewMethods[number]>> = {
    'groups.phone.review.list': async () => {
      const entries = [...this.entries.values()]
      for (const entry of entries) {
        this.current(entry)
        const { review, local, opId } = entry
        if (!entry.busy && (review.now.state === 'unknown' || review.now.state === 'adding')) {
          const prior = review.now
          const state = await local.journal.status(opId)
          this.current(entry)
          if (review.now === prior && state.state !== 'confirm_on_computer') this.record(entry, state)
        } else if (review.now.state === 'confirm_on_computer' && review.expires <= Date.now()) {
          await this.decide(review.groupId, review.reviewId)
        }
      }
      for (const entry of entries) this.current(entry)
      return { requests: entries.map(entry => structuredClone(entry.review)) }
    },
    'groups.phone.review.confirm': ({ groupId, reviewId, digest: hash }) => this.decide(groupId, reviewId, hash),
    'groups.phone.review.end': ({ groupId, reviewId }) => this.decide(groupId, reviewId)
  } satisfies GroupPermissionHandlers

  clear() {
    for (const entry of this.entries.values()) entry.remove()
    this.listeners.clear()
  }
}
