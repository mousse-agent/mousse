import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isId } from '../../shared/net/ids'
import type { NodeId } from '../../shared/net'
import { atomicWriteJsonSync } from '../data/AtomicFs'

/** The key of this computer's own nickname; other devices are keyed by their node id. */
export const SELF_NICKNAME = 'self'

/** Longest nickname kept, in characters. */
export const NICKNAME_MAX = 64

/** What `bridge.nicknames` answers: this computer's nickname and the other devices', by node id. */
export interface DeviceNicknamesView {
  self?: string
  nodes: Record<string, string>
}

/** The name as it is kept: no control or direction characters, spaces folded, cut to `NICKNAME_MAX`; empty clears. */
export function cleanNickname(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return text ? Array.from(text).slice(0, NICKNAME_MAX).join('').trim() : undefined
}

/**
 * The names this person gave devices on this computer only (Settings → Devices, `bridge nickname`). They are shown
 * here in place of the name the device has on the signed roster or its pairing; nothing about them is sent to another
 * computer, and the roster is not changed. Kept in the profile (`device-nicknames.json`), so they outlive updates.
 */
export class DeviceNicknames {
  private readonly file: string
  private cache?: DeviceNicknamesView
  /** The file is there but could not be read: nothing is saved over it, so no nickname in it is lost. */
  private unreadable = false
  private readonly listeners = new Set<() => void>()

  constructor(profileDir: string) {
    this.file = join(profileDir, 'device-nicknames.json')
  }

  private read(): DeviceNicknamesView {
    if (this.cache) return this.cache
    const view: DeviceNicknamesView = { nodes: {} }
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { self?: unknown; nodes?: unknown }
      const self = cleanNickname(raw.self)
      if (self) view.self = self
      if (raw.nodes && typeof raw.nodes === 'object')
        for (const [node, value] of Object.entries(raw.nodes as Record<string, unknown>)) {
          const name = cleanNickname(value)
          if (name && isId('node', node)) view.nodes[node] = name
        }
    } catch (error) {
      // No file yet: no nicknames. One that cannot be read is read again next time, and never written over.
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.unreadable = true
        return view
      }
    }
    this.unreadable = false
    this.cache = view
    return view
  }

  /** The nickname of `node`, or of this computer for `SELF_NICKNAME`; undefined when it has none. */
  get(node: NodeId | typeof SELF_NICKNAME | string): string | undefined {
    const view = this.read()
    return node === SELF_NICKNAME ? view.self : Object.hasOwn(view.nodes, node) ? view.nodes[node] : undefined
  }

  view(): DeviceNicknamesView {
    const view = this.read()
    return { ...(view.self ? { self: view.self } : {}), nodes: { ...view.nodes } }
  }

  /** Gives `node` (or this computer) a nickname; an empty or missing name goes back to its real name. */
  set(node: NodeId | typeof SELF_NICKNAME, name: string | undefined | null): DeviceNicknamesView {
    if (node !== SELF_NICKNAME && !isId('node', node)) throw new Error('A device nickname needs a node id')
    const clean = cleanNickname(name ?? '')
    const next = this.view()
    if (this.unreadable) throw new Error('The saved device names could not be read, so nothing was changed')
    if (node === SELF_NICKNAME) {
      if (clean) next.self = clean
      else delete next.self
    } else if (clean) next.nodes[node] = clean
    else delete next.nodes[node]
    atomicWriteJsonSync(this.file, next)
    this.cache = next
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
    return this.view()
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/** A row as another computer may see it: its own name back in `name`, the nickname given here left out. */
export function withRealName<T extends { name?: string; realName?: string }>(row: T): T {
  if (row.realName === undefined) return row
  const { realName, ...rest } = row
  return { ...rest, name: realName } as T
}
