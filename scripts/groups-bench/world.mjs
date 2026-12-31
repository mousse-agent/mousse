// Groups as their server holds them, with made-up people and one memory for all of them: what each call and live update
// looks like. The stand-in client program answers from it (`client-standin.mjs`), and so do tests and the preview.
import { createHash } from 'node:crypto'

const hex = (numbers) => [...numbers].map((n) => n.toString(16).padStart(8, '0')).join('')
export const newId = () => hex(crypto.getRandomValues(new Uint32Array(4)))
/** A stable made-up ID for a name. */
export const idOf = (name) =>
  hex([1, 2, 3, 4].map((seed) => [...name].reduce((sum, letter) => Math.imul(sum ^ letter.codePointAt(0), 0x01000193) >>> 0, Math.imul(0x811c9dc5, seed) >>> 0)))
export const refuse = (code) => Object.assign(new Error(code), { code })
export const without = (object, ...keys) => Object.fromEntries(Object.entries(object).filter(([key, value]) => !keys.includes(key) && value !== undefined))

export const newChannel = (channelId, name) => ({
  channelId, name, isGeneral: name === 'general', adminsOnly: false, clock: 0, head: 0, floor: 0, messages: [], done: {}, sent: {}, read: {}, muted: []
})

/** Several Groups as their server holds them. Everything of it is plain data, so it can be written down and read back. */
export class World {
  /** `now`: the time, for tests that move it. `page`: the most messages of one page. */
  constructor(state, { now = Date.now, page = 40 } = {}) {
    this.state = state ?? { era: newId(), groups: [], bytes: {} }
    this.now = now
    this.most = page
    this.listeners = new Set()
  }

  addGroup({ name, people, bots = [], channels = ['general'], retentionDays = 0 }) {
    const members = people.map((one, at) => ({ memberId: idOf(one), name: one, role: at ? 'member' : 'owner' }))
    const group = {
      groupId: idOf('group ' + name), name, revision: 1, retentionDays, members,
      bots: bots.map(({ name, owner = people[0], look }) => ({ botId: idOf('bot ' + name), name, ownerMemberId: idOf(owner), online: true, ...(look ? { look } : {}) })),
      channels: channels.map((channel) => newChannel(idOf(`${name} #${channel}`), channel))
    }
    this.state.groups.push(group)
    return group
  }

  group(groupId) {
    const group = this.state.groups.find((g) => g.groupId === groupId)
    if (!group) throw refuse('access_denied')
    return group
  }
  channel(groupId, channelId) {
    const channel = this.group(groupId).channels.find((c) => c.channelId === channelId)
    if (!channel) throw refuse('access_denied')
    return channel
  }
  /** How far the live updates of a channel have come for `me`: its changes, and what they read. */
  place(channel, me) {
    return `${this.state.era}.${channel.clock}.${Object.keys(channel.read[me] ?? {}).length && Math.max(...Object.values(channel.read[me]).map((read) => read.at))}`
  }
  readTo(channel, me, list = '') {
    return channel.read[me]?.[list]?.to ?? 0
  }

  /** `me` as this member sees it. */
  wire(channel, record, me, { inner = false, sent = [] } = {}) {
    const removed = record.removed ? { text: '', removed: record.removed } : { text: record.text }
    const { question, answer } = record
    const message = {
      ...without(record, 'text', 'removed', 'question', 'answer', 'clientMessageId', 'files'),
      sequence: String(record.sequence), clock: String(record.clock), ...removed,
      ...(!record.removed && record.files ? { files: record.files } : {}),
      ...(record.reactions?.length ? {} : { reactions: undefined }),
      ...(question ? { question: { messageId: question.messageId, ...(this.find(channel, question.messageId)?.version !== question.version ? { changed: true } : {}) } } : {}),
      ...(record.clientMessageId && record.memberId === me && sent.includes(record.clientMessageId) ? { clientMessageId: record.clientMessageId } : {})
    }
    if (inner) return without(message)
    const replies = channel.messages.filter((m) => m.parentId === record.messageId && !m.removed)
    if (replies.length) {
      const read = this.readTo(channel, me, record.messageId)
      const following = record.memberId === me || record.people?.includes(me) || replies.some((m) => m.memberId === me || m.people?.includes(me))
      const unread = replies.filter((m) => !m.alsoInChannel && m.sequence > read && (m.botId || m.memberId !== me)).length
      const last = replies.at(-1)
      const writers = [...new Map(replies.map(({ memberId, botId }) => [botId ?? memberId, { memberId, ...(botId ? { botId } : {}) }]).reverse()).values()].slice(0, 5)
      message.replies = { count: replies.length, lastSequence: String(last.sequence), lastAt: last.committed, writers, ...(following ? { following: true, ...(unread ? { unread } : {}) } : {}) }
    }
    if (answer && !record.removed) {
      const chosen = answer.replyId && this.find(channel, answer.replyId)
      const state = !answer.replyId ? 'none' : !chosen || chosen.removed ? 'removed' : chosen.version === answer.replyVersion ? 'chosen' : 'changed'
      message.answer = {
        version: answer.version, state, ...(answer.replyId ? { by: answer.by, at: answer.at } : {}),
        ...(state === 'chosen' || state === 'changed' ? { message: this.wire(channel, chosen, me, { inner: true }) } : {})
      }
    }
    return without(message)
  }
  find(channel, messageId) {
    return channel.messages.find((m) => m.messageId === messageId && m.sequence > channel.floor)
  }
  /** Something about these messages changed, which moves the channel's clock and is told. */
  touch(group, channel, ...records) {
    const all = new Set(records.filter(Boolean))
    for (const record of [...all]) {
      if (record.parentId) all.add(this.find(channel, record.parentId))
      for (const other of channel.messages) if (other.answer?.replyId === record.messageId || other.question?.messageId === record.messageId) all.add(other)
    }
    all.delete(undefined)
    channel.clock++
    for (const record of all) record.clock = channel.clock
    this.tell({ reason: 'messages', group, channel, records: [...all].sort((a, b) => a.sequence - b.sequence) })
  }
  tell(change) {
    for (const listener of this.listeners) listener(change)
  }

  unread(channel, me) {
    const mine = (m) => !m.botId && m.memberId === me
    const kept = channel.messages.filter((m) => m.sequence > channel.floor && !m.removed)
    return {
      unread: kept.filter((m) => (!m.parentId || m.alsoInChannel) && !mine(m) && m.sequence > this.readTo(channel, me)).length,
      unreadReplies: kept.filter((m) => !m.parentId).reduce((sum, m) => sum + (this.wire(channel, m, me).replies?.unread ?? 0), 0),
      maxRead: String(this.readTo(channel, me))
    }
  }
  /** The messages under which `me` has unread replies, the newest reply first. */
  repliesTo(channel, me, most = 8) {
    const waiting = channel.messages.filter((m) => !m.parentId && m.sequence > channel.floor).map((m) => this.wire(channel, m, me)).filter((m) => m.replies?.unread)
    return waiting.length ? waiting.sort((a, b) => b.replies.lastSequence - a.replies.lastSequence).slice(0, most).map((m) => m.messageId) : undefined
  }
  markRead(group, channel, me, list, sequence) {
    if (this.readTo(channel, me, list) >= sequence) return
    const read = (channel.read[me] ??= {})
    read[list] = { to: sequence, at: 1 + Math.max(0, ...Object.values(read).map((one) => one.at)) }
    this.tell({ reason: 'read', group, channel, me, list })
  }

  page(channel, me, { groupId, channelId, parentId, before, after, around, clientMessageIds: sent = [] }) {
    let list = parentId ?? ''
    if (around) {
      const target = this.find(channel, around)
      if (!target) throw refuse('gone')
      if (!parentId && target.parentId && !target.alsoInChannel) list = target.parentId
    }
    const parent = list && this.find(channel, list)
    if (list && !parent && !channel.messages.some((m) => m.parentId === list)) throw refuse('gone')
    const all = channel.messages.filter((m) => m.sequence > channel.floor && (list ? m.parentId === list : !m.parentId || m.alsoInChannel))
    let from = 0, to = all.length
    if (before !== undefined) to = all.filter((m) => m.sequence < Number(before)).length
    if (after !== undefined) from = all.filter((m) => m.sequence <= Number(after)).length
    if (around) from = Math.max(0, all.findIndex((m) => m.messageId === around) - this.most / 2)
    if (after !== undefined || around) to = Math.min(to, from + this.most)
    else from = Math.max(0, to - this.most)
    const records = all.slice(from, to)
    const known = new Set(records.map((m) => m.messageId))
    const parents = list ? [] : [...new Set(records.flatMap((m) => (m.parentId && !known.has(m.parentId) ? [m.parentId] : [])))]
    const orExpired = (messageId) => {
      const record = this.find(channel, messageId)
      return record ? this.wire(channel, record, me) : { messageId, expired: true }
    }
    return without({
      groupId, channelId, parentId: list || undefined, parent: list ? orExpired(list) : undefined, clock: String(channel.clock), head: String(channel.head),
      floor: channel.floor ? String(channel.floor) : undefined,
      from: String(after !== undefined ? Math.max(Number(after), channel.floor) + 1 : from ? records[0].sequence : channel.floor + 1), to: String(to < all.length && before === undefined ? records.at(-1).sequence : before === undefined ? channel.head : Number(before) - 1),
      older: from > 0 || undefined, newer: ((after !== undefined || !!around) && to < all.length) || undefined,
      messages: records.map((m) => this.wire(channel, m, me, { sent })), parents: parents.length ? parents.map(orExpired) : undefined, maxRead: String(this.readTo(channel, me, list))
    })
  }

  /** What the client answers a request of `me`. */
  ask(me, op, input) {
    const groupsOf = this.state.groups.filter((g) => g.members.some((m) => m.memberId === me))
    const summary = (g) => {
      const { role } = g.members.find((m) => m.memberId === me)
      return {
        groupId: g.groupId, name: g.name, revision: String(g.revision), myMemberId: me, role, membersCanAddChannels: true, membersCanInvite: true,
        channels: g.channels.map((c) => ({ channelId: c.channelId, name: c.name, isGeneral: c.isGeneral, ...this.unread(c, me) }))
      }
    }
    if (op === 'groups.list')
      return { groups: groupsOf.map((g) => (g.old ? { groupId: g.groupId, name: g.name, unreachable: 'server_update_required', channels: [] } : summary(g))) }
    if (input.groupId && !groupsOf.some((g) => g.groupId === input.groupId)) throw refuse('access_denied')
    if (input.groupId && this.group(input.groupId).old) throw refuse('server_update_required')
    if (op === 'groups.info') {
      const g = this.group(input.groupId)
      // Whose picture somebody follows is told to them alone.
      return { ...summary(g), retentionDays: g.retentionDays, members: g.members.map((m) => (m.memberId === me ? m : without(m, 'follows'))), bots: g.bots }
    }
    if (op === 'groups.features')
      return this.group(input.groupId).oldFeatures ? { groupId: input.groupId, methods: ['groups.features'] }
        : { groupId: input.groupId, methods: ['groups.audience', 'groups.files.begin', 'groups.files.part', 'groups.files.read', 'groups.messages.get'] }
    const group = this.group(input.groupId)
    if (op.startsWith('groups.picture.')) return this.picture(group, me, op, input)
    const channel = this.channel(input.groupId, input.channelId)
    const place = { groupId: input.groupId, channelId: input.channelId }
    const byId = (messageId) => {
      const record = this.find(channel, messageId)
      if (!record) throw refuse('gone')
      return record
    }
    const at = this.now()
    switch (op) {
      case 'groups.audience':
        return { ...place, revision: String(group.revision), open: channel.isGeneral, readers: group.members.map((m) => ({ ...without(m, 'picture', 'follows'), because: ['member', ...(group.bots.some((b) => b.ownerMemberId === m.memberId) ? ['botOwner'] : [])] })), bots: group.bots.map(({ botId, name, ownerMemberId }) => ({ botId, name, ownerMemberId })) }
      case 'groups.channels.info':
        return {
          ...place, name: channel.name, isGeneral: channel.isGeneral, ...this.unread(channel, me), revision: String(group.revision), memberIds: group.members.map((m) => m.memberId),
          botIds: group.bots.map((b) => b.botId), canManage: !channel.isGeneral, adminsOnly: channel.adminsOnly, muted: channel.muted.includes(me)
        }
      case 'groups.open': {
        const page = this.page(channel, me, input)
        const newest = page.messages.at(-1)
        if (newest) this.markRead(group, channel, me, input.parentId ?? '', Number(newest.sequence))
        return input.parentId ? page : without({ ...page, repliesTo: this.repliesTo(channel, me) })
      }
      case 'groups.history':
        return this.page(channel, me, input)
      case 'groups.messages.get': {
        const found = input.messageIds.map((id) => this.find(channel, id))
        return { ...place, clock: String(channel.clock), messages: found.filter(Boolean).map((m) => this.wire(channel, m, me)), gone: input.messageIds.filter((_, i) => !found[i]) }
      }
      case 'groups.messages.read': {
        const list = input.parentId ?? ''
        this.markRead(group, channel, me, list, Number(input.sequence))
        const unread = list ? this.wire(channel, byId(list), me).replies?.unread ?? 0 : this.unread(channel, me).unread
        return { ...place, ...(list ? { parentId: list } : {}), maxRead: String(this.readTo(channel, me, list)), unread }
      }
      case 'groups.send': {
        const known = channel.sent[input.clientMessageId]
        const same = JSON.stringify(input)
        if (known) {
          if (known.same !== same) throw refuse('id_conflict')
          return known.receipt
        }
        const parent = input.parentId && this.find(channel, input.parentId)
        if (parent?.parentId) throw refuse('invalid_request')
        const { clientMessageId, createdAt, groupId: _g, channelId: _c, mentions = [], people = [], files, ...rest } = input
        const record = {
          messageId: newId(), ...rest, memberId: me, created: createdAt ?? at, committed: at, version: '0', clientMessageId,
          ...(mentions.length ? { mentions } : {}), ...(people.length ? { people } : {}),
          ...(files ? { files: files.map((uploadId, index) => ({ index, ...without(this.state.bytes[uploadId], 'data') })) } : {})
        }
        this.write(group, channel, record)
        for (const [index, uploadId] of (files ?? []).entries()) this.state.bytes[`${record.messageId}/${index}`] = this.state.bytes[uploadId]
        const receipt = { ...place, ...(input.parentId ? { parentId: input.parentId } : {}), clientMessageId, messageId: record.messageId, sequence: String(record.sequence), created: record.created, committed: at }
        channel.sent[clientMessageId] = { same, receipt }
        return receipt
      }
      case 'groups.react': {
        const record = byId(input.messageId)
        if (record.removed) throw refuse('gone')
        const others = (record.reactions ?? []).filter((r) => r.emoji !== input.emoji)
        const was = record.reactions?.find((r) => r.emoji === input.emoji)
        if (!!was?.memberIds.includes(me) !== input.on) {
          const memberIds = input.on ? [...(was?.memberIds ?? []), me] : was.memberIds.filter((id) => id !== me)
          record.reactions = was
            ? record.reactions.flatMap((r) => (r !== was ? [r] : memberIds.length ? [{ emoji: input.emoji, memberIds }] : []))
            : [...others, { emoji: input.emoji, memberIds }]
          this.touch(group, channel, record)
        }
        return { ...place, message: this.wire(channel, record, me) }
      }
      case 'groups.messages.edit':
      case 'groups.messages.remove':
      case 'groups.messages.answer':
        return this.change(group, channel, me, op, input, at)
      case 'groups.channels.mute':
        return {}
      default:
        throw refuse('unsupported')
    }
  }
  /** A new message takes the channel's next number. */
  write(group, channel, record) {
    channel.messages.push(Object.assign(record, { sequence: ++channel.head }))
    this.touch(group, channel, record)
    return record
  }
  change(group, channel, me, op, input, at) {
    const record = this.find(channel, input.messageId)
    const saved = (state = 'saved') => ({ state, message: this.wire(channel, this.find(channel, input.messageId), me) })
    if (!record) return { state: 'gone', messageId: input.messageId, reason: 'expired' }
    const same = JSON.stringify(input)
    const known = channel.done[input.opId]
    if (known) {
      if (known !== same) throw refuse('id_conflict')
      return record.removed && op !== 'groups.messages.remove' ? { state: 'gone', messageId: record.messageId, reason: 'removed' } : saved()
    }
    const mine = record.memberId === me
    if (op === 'groups.messages.remove') {
      if (!mine && group.members.find((m) => m.memberId === me).role === 'member') throw refuse('access_denied')
      if (!record.removed) {
        for (const key of ['files', 'mentions', 'people', 'everyone', 'reactions', 'answer', 'edited', 'fallback']) delete record[key]
        Object.assign(record, { text: '', removed: { by: me, at } })
        this.touch(group, channel, record)
      }
    } else {
      if (!mine || record.botId) throw refuse('access_denied')
      if (record.removed) return { state: 'gone', messageId: record.messageId, reason: 'removed' }
      if (op === 'groups.messages.edit') {
        if (record.version !== input.seen) return saved('changed')
        for (const key of ['mentions', 'people', 'everyone']) delete record[key]
        Object.assign(record, { text: input.text, version: newId(), edited: at, ...(input.mentions.length ? { mentions: input.mentions } : {}), ...(input.people?.length ? { people: input.people } : {}), ...(input.everyone ? { everyone: input.everyone } : {}) })
        this.touch(group, channel, record)
      } else {
        const reply = input.answer && this.find(channel, input.answer.messageId)
        if (input.answer && (!reply || reply.removed)) return { state: 'gone', messageId: input.answer.messageId, reason: reply ? 'removed' : 'expired' }
        if ((record.answer?.version ?? '0') !== input.seen || (reply && reply.version !== input.answer.version)) return saved('changed')
        if (reply && reply.parentId !== record.messageId && reply.question?.messageId !== record.messageId) throw refuse('invalid_request')
        record.answer = { version: newId(), by: me, at, ...(reply ? { replyId: reply.messageId, replyVersion: reply.version } : {}) }
        this.touch(group, channel, record)
      }
    }
    channel.done[input.opId] = same
    return saved()
  }

  /** Somebody puts a picture of themselves into a Group or takes it away, or reads that of another. */
  picture(group, me, op, input) {
    const at = (picture) => `picture/${group.groupId}/${picture}`
    if (op === 'groups.picture.read') {
      const { groupId, memberId, picture } = input
      if (group.members.find((m) => m.memberId === memberId)?.picture !== picture) throw refuse('gone')
      return { groupId, memberId, picture, data: this.state.bytes[at(picture)] }
    }
    if (input.expectedRevision !== String(group.revision)) throw refuse('stale_revision')
    const row = group.members.find((m) => m.memberId === me)
    delete row.picture
    delete row.follows
    if (input.picture) {
      const { data, follows } = input.picture
      row.picture = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')
      if (follows) row.follows = follows
      this.state.bytes[at(row.picture)] = data
    }
    group.revision++
    this.tell({ reason: 'revision', group })
    return { revision: String(group.revision), picture: row.picture ?? null }
  }

  /** What somebody does on another device, by their name: `{ who, to: 'Group #channel', text, … }`. */
  by(who, where, op, input) {
    const [name, channelName] = where.split(' #')
    const group = this.state.groups.find((g) => g.name === name)
    const channel = group.channels.find((c) => c.name === channelName)
    const place = { groupId: group.groupId, channelId: channel.channelId }
    const bot = group.bots.find((b) => b.name === who)
    if (op === 'say') {
      const { text, at = this.now(), ...rest } = input
      return this.write(group, channel, { messageId: newId(), text, memberId: bot?.ownerMemberId ?? idOf(who), ...(bot ? { botId: bot.botId } : {}), created: at, committed: at, version: '0', ...rest })
    }
    // Its server is too old for the app from here on, or was updated.
    if (op === 'old') return void (group.old = input.old)
    if (op === 'picture') return this.picture(group, idOf(who), 'groups.picture.set', { expectedRevision: String(group.revision), picture: input.data ? input : null })
    const change = { opId: newId(), createdAt: this.now() }
    const record = input.messageId && this.find(channel, input.messageId)
    if (op === 'edit') return this.ask(idOf(who), 'groups.messages.edit', { ...place, ...change, seen: record.version, mentions: [], ...input })
    if (op === 'remove') return this.ask(idOf(who), 'groups.messages.remove', { ...place, ...change, ...input })
    if (op === 'answer') return this.ask(idOf(who), 'groups.messages.answer', { ...place, ...change, seen: record.answer?.version ?? '0', messageId: input.messageId, answer: input.reply ? { messageId: input.reply, version: this.find(channel, input.reply).version } : null })
    if (op === 'expire') {
      channel.floor = Number(input.upTo)
      channel.clock++
      return this.tell({ reason: 'reset', group, channel })
    }
    return this.ask(idOf(who), op, { ...place, ...input })
  }

  /** The live updates of these channels for `me`, from the places they were left at. Gives the watch's answer. */
  watch(me, { groupId, channelIds, places = {} }, deliver) {
    const group = this.group(groupId)
    const watched = channelIds.map((id) => this.channel(groupId, id))
    const event = (channel, reason, more) => ({ groupId, channelId: channel.channelId, reason, place: this.place(channel, me), ...more })
    const changed = (channel, records) => event(channel, 'messages', { clock: String(channel.clock), messages: records.map((m) => this.wire(channel, m, me)) })
    const read = (channel, list) => event(channel, 'read', { maxRead: String(this.readTo(channel, me, list)), ...(list ? { parentId: list, unread: this.wire(channel, this.find(channel, list), me).replies?.unread ?? 0 } : {}) })
    const listener = ({ reason, group: of, channel, records, me: who, list }) => {
      if (of !== group) return
      if (reason === 'revision') return deliver({ groupId, reason, revision: String(group.revision) })
      if (!watched.includes(channel)) return
      if (reason === 'messages') deliver(changed(channel, records))
      else if (reason === 'reset') deliver(event(channel, reason, { cause: 'floor', floor: String(channel.floor) }))
      else if (who === me) deliver(read(channel, list))
    }
    this.listeners.add(listener)
    const missed = []
    const channels = watched.map((channel) => {
      const [era, clock, reads] = (places[channel.channelId] ?? '').split('.')
      const reset = era !== '' && era !== this.state.era
      if (era && !reset) {
        const later = channel.messages.filter((m) => m.clock > Number(clock) && m.sequence > channel.floor)
        // The place of each covers only what was told by then: the app can stop in between.
        const upTo = (told) => `${era}.${channel.clock}.${told}`
        if (later.length) missed.push({ ...changed(channel, later), place: upTo(reads) })
        for (const [list, { at }] of Object.entries(channel.read[me] ?? {}).sort(([, a], [, b]) => a.at - b.at))
          if (at > Number(reads) && (!list || this.find(channel, list))) missed.push({ ...read(channel, list), place: upTo(at) })
      }
      return { channelId: channel.channelId, place: this.place(channel, me), head: String(channel.head), maxRead: this.unread(channel, me).maxRead, ...(channel.floor ? { floor: String(channel.floor) } : {}), ...(reset ? { reset: true } : {}) }
    })
    return { ack: { groupId, channels, revision: String(group.revision) }, missed, stop: () => this.listeners.delete(listener) }
  }
}
