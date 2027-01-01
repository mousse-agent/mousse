import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import spaces from '../../fixtures/groups/spacesOperations.json'

const GUARDED = 'groups.bots.reply.guarded'

/** A Groups client and the Group's server behind it, as they are at the next question. Neither is real. */
export class AnsweringClients {
  client = true
  server = true
  /** The server can't be reached. */
  away = false
  /** It can be reached, and doesn't say what it can do. */
  silent = false
  /** How many starts fail from now on. */
  failing = 0
  starts = 0
  asked: string[] = []
  private child?: EventEmitter

  start = () => {
    this.starts++
    if (this.failing > 0) {
      this.failing--
      throw new Error('the client did not start')
    }
    const stdout = new PassThrough()
    const child: EventEmitter = Object.assign(new EventEmitter(), {
      stdout,
      stdin: new Writable({
        write: (bytes: Buffer, _encoding, done) => {
          const { id, op, input } = JSON.parse(bytes.subarray(5).toString()) as { id: number; op: string; input: { groupId?: string; channelIds?: string[] } }
          done()
          queueMicrotask(() => stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...this.answer(op, input) }))))
        }
      }),
      kill: () => child.emit('close')
    })
    return (this.child = child) as never
  }

  /** The server ends its watch of that Group. */
  endWatch(groupId: string) {
    (this.child as unknown as { stdout: PassThrough }).stdout.emit('data', Buffer.from(jsonFrame({ ev: 'groups.changed', groupId, reason: 'ended', error: 'unavailable' })))
  }

  get questions() {
    return this.asked.filter((op) => op === 'groups.features').length
  }

  die() {
    this.child?.emit('close')
  }

  private answer(op: string, input: { groupId?: string; channelIds?: string[] }) {
    if (op === 'hello') return { result: { version: 2, capabilities: [...spaces.operations.filter((one) => one !== GUARDED), ...(this.client ? [GUARDED] : [])] } }
    this.asked.push(op)
    if (this.away) return { error: 'unavailable' }
    if (op === 'groups.watch') return { result: { groupId: input.groupId, channels: input.channelIds!.map((channelId) => ({ channelId, place: 'p', head: '0' })) } }
    if (op === 'groups.unwatch') return { result: { groupId: input.groupId, unwatched: false } }
    if (this.silent) return { error: 'unavailable' }
    // Only whether the Group answers is asked with this (`SilentGroups`), and a refusal is an answer.
    if (op === 'groups.info') return { error: 'access_denied' }
    return { result: { groupId: input.groupId, methods: ['groups.rights.read', ...(this.server ? [GUARDED] : [])] } }
  }
}
