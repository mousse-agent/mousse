import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { NetError, isId, type NodeId } from '../../../shared/net'
import { ME, type Person, type PersonId, type ProjectScope } from '../../../shared/accessByPerson'
import { isLevel, isPersonName, isProjectScope, isWhose, type Level, type Whose } from '../../../shared/people'
import { peekNetDatabase, type NetDatabase } from './database'

/** What somebody could do before and can do now. */
export interface AccessChange {
  before: Person
  /** null: nobody's any more, as after the pairing went. */
  after: Person | null
  nodes: readonly NodeId[]
  /** The end of an earlier handover is tried again, or is over: nobody's rights changed now. */
  again?: true
  /** With `again`: only editor programs are left to end; the device is the next person's in everything else. */
  editors?: true
}

/** Whoever holds a device nobody was asked about yet: nothing may be done from it. */
const nobody = (node: NodeId): Person => ({ id: node, name: '', level: 'off', projects: null })
/** `node` is in nobody's hands: its person stands only for what it could do before there were people. */
export const isUnplaced = (person: Person, node: NodeId): boolean => person.id === node
/**
 * Whether `node`, which `before` holds, goes to somebody else when `to` has it (undefined: nobody, or somebody new).
 * Saying for the first time whose a device is hands it to no one: whoever held it still does.
 */
export const changesHands = (before: Person, node: NodeId, to: PersonId | undefined): boolean => !isUnplaced(before, node) && before.id !== to

// A handover is saved together with a mark, which goes once the work of the person before has ended.
const MARKS = 'net_unfinished_handovers'
const MARKS_TABLE = `CREATE TABLE IF NOT EXISTS ${MARKS}(node TEXT PRIMARY KEY, handover TEXT NOT NULL) STRICT`
/** Starts a mark of which only the editor programs are left: finding those takes a while, so nothing else waits for it. */
const EDITORS = 'editors:'
const marked = (database: DatabaseSync, editors = false): NodeId[] =>
  database.prepare(`SELECT node,handover FROM ${MARKS}`).all().filter((row) => String(row.handover).startsWith(EDITORS) === editors).map((row) => String(row.node) as NodeId)
/** The devices whose handover the last run was stopped in, read before the profile's storage is opened. */
export function handoversCutShort(profileDir: string): NodeId[] {
  return peekNetDatabase(profileDir, (database) =>
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(MARKS) ? marked(database) : []) ?? []
}

const PERSON_OF = 'SELECT p.id,p.name,p.level,p.projects FROM net_node_person n JOIN net_person p ON p.id=n.person WHERE n.node=?'
/**
 * What is kept for a computer the Mousse ID links by itself (`computerReservation`, netEngine/store.ts), and the pairings
 * that are over or ending: no device its owner sees.
 */
const KEPT = "SELECT local_id FROM net_engine_pending_access WHERE invitation LIKE 'account:computer:%'"
const OVER = "SELECT local_id FROM net_engine_peers WHERE state IN ('removing','removed','replaced','key_replaced','ended')"
const FORGET_EMPTY = `DELETE FROM net_person WHERE id!='${ME}' AND id NOT IN (SELECT person FROM net_node_person)`

function toPerson(row: Record<string, unknown>): Person {
  // A list this build can't read shows nothing, never everything.
  let projects: ProjectScope = null
  if (row.projects !== null) {
    const list: unknown = JSON.parse(String(row.projects))
    projects = isProjectScope(list) ? list : []
  }
  return { id: String(row.id), name: String(row.name), level: isLevel(row.level) ? row.level : 'off', projects }
}

/**
 * The people this computer knows and whose each paired device is (`net_person`, `net_node_person`). One pairing is one
 * node here, on either network. Asked for every call and every push to a live view, so it answers from memory; what is in
 * memory is read again after each write is on disk, whoever wrote it, and the listeners hear what became different.
 */
export class SqlitePeople {
  private byNode = new Map<string, Person>()
  private readonly listeners = new Set<(change: AccessChange) => void>()
  private readonly handed = new Map<NodeId, number>()
  /** The devices of which a handover isn't over: whether what the person before left is being ended now, or waits for `resumeHandovers`. */
  private readonly held: Map<NodeId, boolean>
  /** Set by what ends the work of a person here (`BridgeProfileService`): where nothing does, nothing would let a device go. */
  endsWork = false
  /** The devices of which only the editor programs of the person before are left: whether they are being ended now. */
  private readonly editorsLeft: Map<NodeId, boolean>
  constructor(private readonly db: NetDatabase) {
    db.database.exec(MARKS_TABLE)
    this.held = new Map(marked(db.database).map((node) => [node, false]))
    this.editorsLeft = new Map(marked(db.database, true).map((node) => [node, false]))
    this.byNode = this.read()
  }

  personOf(node: NodeId): Person {
    return this.byNode.get(node) ?? nobody(node)
  }
  /**
   * How often `node` went to somebody else since the start. Work that waits before it begins compares it, so what one
   * person asked for never begins once the device is another's, nor when it came back meanwhile.
   */
  handovers(node: NodeId): number {
    return this.handed.get(node) ?? 0
  }
  /** Whether anything is known of whose `node` is: false for one that was paired and not placed. */
  known(node: NodeId): boolean {
    return this.byNode.has(node)
  }
  person(id: PersonId): Person | undefined {
    const row = this.db.database.prepare('SELECT id,name,level,projects FROM net_person WHERE id=?').get(id)
    return row && toPerson(row)
  }
  nodesOf(id: PersonId): NodeId[] {
    return [...this.byNode].filter(([, person]) => person.id === id).map(([node]) => node as NodeId)
  }
  /** Every device somebody was named for. */
  nodes(): NodeId[] {
    return [...this.byNode.keys()] as NodeId[]
  }
  /** The devices whose person may not work here. */
  belowFull(): NodeId[] {
    return [...this.byNode].filter(([, person]) => person.level !== 'full').map(([node]) => node as NodeId)
  }
  /** Everybody the owner named, me first and the others by name. */
  list(): Person[] {
    return this.db.database
      .prepare(`SELECT id,name,level,projects FROM net_person WHERE id NOT IN (SELECT node FROM net_node_person) ORDER BY id!='${ME}',name COLLATE NOCASE,id`)
      .all()
      .map(toPerson)
  }

  /** `nodes` (the pairings of one device) are `whose`'s from now on. */
  place(nodes: readonly NodeId[], whose: Whose): Person {
    if (!nodes.length || !nodes.every((node) => isId('node', node)) || !isWhose(whose)) throw new NetError('bad_request')
    return this.write(() => {
      let id: PersonId
      if (typeof whose === 'string') {
        // A device nobody has placed is no person to give another one to.
        if (!this.list().some((person) => person.id === whose)) throw new NetError('bad_request', 'There is no such person here.')
        id = whose
      } else {
        id = `person_${randomUUID()}`
        this.db.database.prepare('INSERT INTO net_person(id,name,level,projects) VALUES(?,?,?,?)')
          .run(id, whose.name.trim(), whose.level, saved(whose.level, whose.projects))
      }
      const before = nodes.map((node) => personIn(this.db, node)?.id).filter((held) => held !== undefined && held !== id)
      for (const node of nodes) assign(this.db, node, id)
      for (const held of before) forgetGone(this.db, held!)
      return this.person(id)!
    })
  }

  change(id: PersonId, change: { name?: string; level?: Level; projects?: ProjectScope }): Person {
    if (
      (change.name !== undefined && !isPersonName(change.name)) ||
      (change.level !== undefined && !isLevel(change.level)) ||
      (change.projects !== undefined && !isProjectScope(change.projects))
    )
      throw new NetError('bad_request')
    if (id === ME) throw new NetError('bad_request', 'You always have Full on your own computer.')
    return this.write(() => {
      const before = this.list().find((person) => person.id === id)
      if (!before) throw new NetError('bad_request', 'There is no such person here.')
      const level = change.level ?? before.level
      const projects = change.projects !== undefined ? change.projects : before.projects
      this.db.database.prepare('UPDATE net_person SET name=?,level=?,projects=? WHERE id=?')
        .run(change.name?.trim() ?? before.name, level, saved(level, projects), id)
      return this.person(id)!
    })
  }

  /** Nobody's any more, so nothing may be done from them. */
  forget(nodes: readonly NodeId[]): void {
    this.write(() => {
      const before = nodes.map((node) => personIn(this.db, node)?.id)
      for (const node of nodes) forgetNode(this.db, node)
      for (const held of before) if (held !== undefined) forgetGone(this.db, held)
    })
  }

  onChange(listener: (change: AccessChange) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** In a transaction that writes any of this, another store's too: it takes effect once on disk, as it was read before. */
  written(): void {
    this.db.beforeCommit(this.readWritten)
  }
  private readonly readWritten = (): (() => void) => {
    const [people, marks] = [this.read(), marked(this.db.database)]
    return () => this.reread(people, marks)
  }
  /** Takes what the tables say now, and tells the listeners what became different. */
  reread(people = this.read(), marks = marked(this.db.database)): void {
    const was = this.byNode
    this.byNode = people
    const unended = new Set(marks)
    const changes = new Map<string, { before: Person; after: Person | null; nodes: NodeId[] }>()
    for (const node of new Set([...was.keys(), ...this.byNode.keys()]) as Set<NodeId>) {
      const before = was.get(node) ?? nobody(node)
      const after = this.byNode.get(node) ?? null
      if (after && same(before, after)) continue
      if (changesHands(before, node, after?.id)) {
        this.handed.set(node, this.handovers(node) + 1)
        // Before anybody hears of it: nothing new begins that the end of the old would take with it.
        // All of what an earlier handover still had to end is this one's now.
        if (unended.delete(node)) {
          this.held.set(node, true)
          this.editorsLeft.delete(node)
        }
      }
      const key = `${before.id}\n${after?.id ?? ''}`
      const change = changes.get(key) ?? { before, after, nodes: [] }
      change.nodes.push(node)
      changes.set(key, change)
    }
    // Given away and back in one write: the same person has it, and what was going still ends.
    const back = [...unended].filter((node) => !this.held.has(node))
    for (const node of back) {
      this.held.set(node, false)
      this.editorsLeft.delete(node)
    }
    for (const change of changes.values()) this.tell(change)
    for (const node of back) this.resumeHandovers(node)
  }
  private tell(change: AccessChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch {
        // One listener failing cannot keep a lowered level from taking effect in the others.
      }
    }
  }

  /** Whether what `node` has going may still be the person before's: until that has ended, nothing of it starts, and it may only read. */
  cutShort(node: NodeId): boolean {
    return this.endsWork && this.held.has(node)
  }
  /** Every device of which that is so. */
  allCutShort(): NodeId[] {
    return this.endsWork ? [...this.held.keys()] : []
  }
  /** The end of what `nodes` left going failed: they wait for `resumeHandovers`. */
  hold(nodes: readonly NodeId[]): void {
    for (const node of nodes) for (const left of [this.held, this.editorsLeft]) if (left.has(node)) left.set(node, false)
  }
  /** Every device of which anything of the person before may still be there, their editor programs too. */
  handingOver(): NodeId[] {
    return this.endsWork ? [...new Set([...this.held.keys(), ...this.editorsLeft.keys()])] : []
  }
  /** All that `handovers` were to end has, but for editor programs: the next person may do all of theirs. */
  workEnded(handovers: readonly string[]): void {
    this.settle(handovers, `UPDATE ${MARKS} SET handover='${EDITORS}'||handover WHERE handover=? AND handover NOT LIKE '${EDITORS}%'`)
  }
  /** The handovers of `nodes` whose end is still to come; with `editors`, those of which only that is left. */
  unfinished(nodes: readonly NodeId[], editors?: true): string[] {
    const mark = this.db.database.prepare(`SELECT handover FROM ${MARKS} WHERE node=?`)
    return nodes.flatMap((node) => mark.all(node).map((row) => String(row.handover))).filter((handover) => !editors || handover.startsWith(EDITORS))
  }
  /** What `handovers` were to end has ended. A later one of the same device stays. */
  finished(handovers: readonly string[]): void {
    this.settle(handovers, `DELETE FROM ${MARKS} WHERE handover IN (?1,'${EDITORS}'||?1)`)
  }
  private settle(handovers: readonly string[], sql: string): void {
    if (handovers.length) this.db.transaction(() => {
      for (const handover of handovers) this.db.database.prepare(sql).run(handover)
    })
    const [left, editors] = [new Set(marked(this.db.database)), marked(this.db.database, true)]
    for (const node of this.editorsLeft.keys()) if (!editors.includes(node)) this.editorsLeft.delete(node)
    for (const node of editors) if (!this.editorsLeft.has(node)) this.editorsLeft.set(node, true)
    for (const node of [...this.held.keys()]) {
      if (left.has(node)) continue
      this.held.delete(node)
      // What was refused meanwhile, there and here, is asked for again.
      const person = this.byNode.get(node)
      if (person) this.tell({ before: person, after: person, nodes: [node], again: true })
    }
  }
  /** Every handover that was cut short and isn't being ended now (of `only`) is told again, as from somebody who has none of the devices now. */
  resumeHandovers(only?: NodeId): void {
    for (const [node, ending] of [...this.held]) {
      if (ending || (only && node !== only)) continue
      this.held.set(node, true)
      this.tell({ before: { id: '', name: '', level: 'full', projects: null }, after: this.byNode.get(node) ?? null, nodes: [node], again: true })
    }
    for (const [node, ending] of [...this.editorsLeft]) {
      if (ending || (only && node !== only)) continue
      this.editorsLeft.set(node, true)
      this.tell({ before: { id: '', name: '', level: 'full', projects: null }, after: this.byNode.get(node) ?? null, nodes: [node], again: true, editors: true })
    }
  }

  private read(): Map<string, Person> {
    return new Map(
      this.db.database.prepare('SELECT n.node,p.id,p.name,p.level,p.projects FROM net_node_person n JOIN net_person p ON p.id=n.person').all()
        .map((row) => [String(row.node), toPerson(row)])
    )
  }
  private write<T>(work: () => T): T {
    return this.db.transaction(() => {
      this.db.charge(4)
      const was = this.read()
      const result = work()
      this.db.database.exec(FORGET_EMPTY)
      const now = this.read()
      for (const [node, before] of was) markHandover(this.db, before, node as NodeId, now.get(node)?.id)
      this.written()
      return result
    })
  }
}

const saved = (level: Level, projects: ProjectScope | undefined): string | null =>
  level === 'read' && projects ? JSON.stringify(projects) : null
const same = (a: Person, b: Person): boolean =>
  a.id === b.id && a.name === b.name && a.level === b.level && JSON.stringify(a.projects) === JSON.stringify(b.projects)

function assign(db: NetDatabase, node: NodeId, person: PersonId): void {
  db.database.prepare('INSERT INTO net_node_person(node,person) VALUES(?,?) ON CONFLICT(node) DO UPDATE SET person=excluded.person').run(node, person)
}

// ---- For another store's own transaction. It has `SqlitePeople.reread` called once that is on disk.

/** Whose `node` is, read from the tables; undefined when it was never placed. */
export function personIn(db: NetDatabase, node: NodeId): Person | undefined {
  const row = db.database.prepare(PERSON_OF).get(node)
  return row && toPerson(row)
}
/** Marks `node` when it goes from `before` to somebody else, or to nobody (`to`). */
export function markHandover(db: NetDatabase, before: Person, node: NodeId, to: PersonId | undefined): void {
  if (!changesHands(before, node, to)) return
  db.database.exec(MARKS_TABLE)
  db.database.prepare(`INSERT OR REPLACE INTO ${MARKS}(node,handover) VALUES(?,?)`).run(node, randomUUID())
}
export function forgetNode(db: NetDatabase, node: NodeId): boolean {
  const gone = Number(db.database.prepare('DELETE FROM net_node_person WHERE node=?').run(node).changes) === 1
  if (gone) db.database.exec(FORGET_EMPTY)
  return gone
}
/**
 * Somebody whose last device was removed or given to another here is gone, so a computer of theirs that is away from the
 * Mousse ID is nobody's when it is back. In the caller's transaction.
 */
export function forgetGone(db: NetDatabase, person: PersonId): void {
  if (person === ME || !db.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_engine_pending_access'").get()) return
  const theirs = 'net_node_person WHERE person=? AND node'
  if (db.database.prepare(`SELECT 1 FROM ${theirs} NOT IN (${KEPT}) AND node NOT IN (${OVER}) LIMIT 1`).get(person)) return
  db.database.prepare(`DELETE FROM ${theirs} IN (${KEPT})`).run(person)
  db.database.exec(FORGET_EMPTY)
}
/** `to` is another pairing of the device `from`, so it is the same person's. */
export function placeLike(db: NetDatabase, from: NodeId, to: NodeId): void {
  const person = personIn(db, from)
  if (!person || from === to) return
  if (isUnplaced(person, from))
    db.database.prepare("INSERT INTO net_person(id,name,level) VALUES(?,'',?) ON CONFLICT(id) DO UPDATE SET level=excluded.level").run(to, person.level)
  assign(db, to, person.id === from ? to : person.id)
}
