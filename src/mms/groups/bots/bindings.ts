import * as fs from 'node:fs'
import { dirname } from 'node:path'
import { GROUP_TOOL_MEMORY, isGroupMemoryChoice, isMemoryChoiceOf, type GroupBotBindingRecord } from '../../../shared/groups'

type File = { v: 1; bindings: GroupBotBindingRecord[] }

/**
 * Which of this profile's Group bots a local Mousse bot answers for, and who may mention it (issue #3287, D5). Kept in
 * one file (`groups/bot-bindings.json`), replaced atomically. Only a missing file is empty: any other fault throws and
 * the file is kept.
 */
export class BotBindings {
  private readonly listeners = new Set<() => void>()

  constructor(private readonly path: string) {}

  list(): GroupBotBindingRecord[] {
    let text: string
    try {
      text = fs.readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const file = JSON.parse(text) as File
    if (file?.v !== 1 || !Array.isArray(file.bindings)) throw new Error('Unreadable bot bindings')
    return file.bindings
  }

  /** What the bot may use now when that person mentions it in that Group; nothing once either is taken off. */
  toolsFor(turn: { groupId: string; groupBotId: string; memberId: string; mousseBotId: string }): readonly string[] {
    const binding = this.list().find((b) => b.groupId === turn.groupId && b.botId === turn.groupBotId)
    // The file is only as good as what wrote it: anything but lists gives nothing.
    if (binding?.mousseBotId !== turn.mousseBotId || !Array.isArray(binding.allowed) || !Array.isArray(binding.tools)) return []
    return binding.allowed.includes(turn.memberId) ? binding.tools.filter((id) => typeof id === 'string') : []
  }

  /** One binding as it counts now: of its memory choices, only those of `account`, who is signed in (undefined: not known). */
  current(groupId: string, botId: string, account: string | undefined): GroupBotBindingRecord | undefined {
    const binding = this.list().find((b) => b.groupId === groupId && b.botId === botId)
    const mine = account === undefined ? undefined : GROUP_TOOL_MEMORY + account
    return binding && { ...binding, tools: binding.tools?.filter((id) => !isGroupMemoryChoice(id) || isMemoryChoiceOf(id, mine)) }
  }

  /** Bind (or rebind) one Group bot. */
  set(binding: GroupBotBindingRecord): void {
    const others = this.list().filter((b) => !(b.groupId === binding.groupId && b.botId === binding.botId))
    this.write([...others, binding])
  }

  remove(groupId: string, botId: string): void {
    this.write(this.list().filter((b) => !(b.groupId === groupId && b.botId === botId)))
  }

  /** Unbind every bot of a Group this profile is no longer in. */
  leave(groupId: string): void {
    const all = this.list()
    const rest = all.filter((b) => b.groupId !== groupId)
    if (rest.length !== all.length) this.write(rest)
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private write(bindings: GroupBotBindingRecord[]): void {
    fs.mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const file: File = { v: 1, bindings }
    fs.writeFileSync(`${this.path}.tmp`, JSON.stringify(file), { mode: 0o600 })
    fs.renameSync(`${this.path}.tmp`, this.path)
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // A listener's fault never undoes a saved binding.
      }
    }
  }
}
