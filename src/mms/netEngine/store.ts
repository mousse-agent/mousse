import { computerIdOf } from '../identity/computer'
import type { StatementSync } from 'node:sqlite'
import { isAgentReach, type BridgeReach } from '../../shared/net/local'
import { narrowPermissionMode, normalizePermissionMode } from '../../shared/permissionMode'
import { readReach } from '../../shared/netEngine/reach'
import { NetError } from '../../shared/net/errors'
import { newId, type NodeId } from '../../shared/net'
import type { NetDatabase } from '../net/store/database'
import { accessLowered, accessPreset, type AccessPresetFields } from '../../shared/net/accessPresets'
import { ENGINE_PRESENCE_TABLE } from '../net/presence'
import { isComputerId, type ComputerId } from '../../shared/ref'
import { newEnrollment } from './computerProof'
import { DEVICE_WAYS, grantWays, type DeviceWay, type GrantWay, type NetEngineEndedWhy } from '../../shared/netEngine/local'

/** Account reservations survive startup until the helper verifies the same membership again. */
/** What stays of an automatic computer between two of its pairings: by its identity, or by its binding in an earlier build. */
export const computerReservation = (of: string): string => `account:computer:${of}`
/** The key the level picked for the phone `identity`, or its block, is kept under until its row exists. */
export const accountReservation = (identity: string): string => `account:${identity}`
/** What `accountGrant` says for a phone, or a computer its owner let in on the account: it binds only automatic links. */
export const ACCOUNT_PHONE = 'phone'

/**
 * Where a pairing is in its life. Only the serving states may call, be served or be read from disk. The `ssh_*`
 * states belong to rows with `source: "ssh"` (Phase 1b §3.6), which 1a's ceremony never touches.
 */
export type EnginePeerState =
  | 'consented'
  | 'joined'
  | 'granted'
  | 'awaiting_pairback'
  | 'connected'
  | 'ssh_requested'
  | 'ssh_granting'
  | 'ssh_granted'
  | 'removing'
  | 'removed'
  /**
   * A newer ceremony with the same device took this pairing's place (`replace`, rule 7): it serves nothing, its grant goes
   * by id and it is pruned by pairing id; a stop in between finishes at the next start. Never the endpoint-wide Remove.
   */
  | 'replaced'
  /**
   * This computer's network key was replaced (its old one was lost): the pairing was made with the old key, so it
   * never serves or dials again and shows "Pair again". The row and what it held stay (`retired`).
   */
  | 'key_replaced'
  /**
   * The other side ended the pairing (`EnginePeerRow.ended`): nothing of it serves and nothing here lists it as a
   * device. The row stays with the access, nickname and thread references kept under its id, which pairing with that
   * device again takes up.
   */
  | 'ended'

/** How the other side ended a pairing: it removed this computer, or it left the Mousse ID account that linked them. */
export interface EngineEnded {
  at: number
  why: NetEngineEndedWhy
  /** The owner dismissed the note about it. */
  dismissed?: boolean
}

/**
 * An SSH add's journal on a row (§3.4). On A (`ssh_requested` → `ssh_granted` → `connected`): the request it sent
 * and the route it used. On B (`ssh_granting` → `ssh_granted` → `connected`): the request that wrote the row.
 */
export interface EngineSshJournal {
  /** 16 random bytes in hex, so it also parses as a grant receipt. */
  requestId: string
  /** When A issued the request, in seconds since 1970 (A's clock). */
  issuedAt?: number
  /** A: the SSH route the request went over. */
  routeId?: string
  /** A: the profile on B, by its selector, or the label of the profile B makes. */
  selector?: string
  newLabel?: string
  /** A: the SSH target as the owner typed it, and the host and user `ssh -G` resolved, for the row's messages. */
  target?: string
  host?: string
  user?: string
  /** A: the remote shell B's SSH server runs commands in (`sh`, `cmd` or `powershell`); none means `sh`. */
  shell?: string
  /** A: the row has been `connected`; after that, `prepare` is never repeated (§3.4 retry safety). */
  everConnected?: boolean
  /** A: B removed this computer (`removed`), so A stops repeating. */
  removed?: boolean
  /** A: whether Mousse on B starts at login, from B's reply. */
  startsAtLogin?: boolean
}

export interface EnginePeerRow {
  /** This computer's own id for the pairing (`newId('node')`); a re-pair after Remove gets a new one. */
  localId: NodeId
  /**
   * This row's own enrollment: random per row (`newEnrollment`), sent and signed in the hello (`computerProof.ts`). A
   * re-pair makes a new row with a new one, so the other side can tell it from this pairing.
   */
  ownEnrollment: string
  endpoint: string
  fingerprint: string
  /** The grant the other computer holds here (its `owner` role on this profile). */
  grant: string
  name: string
  /** A phone: it only uses this computer. Its account or its own hello says so; absent, a computer. */
  deviceKind?: 'phone'
  /**
   * The owner picked this phone's bots here (`bots.forDevice.set`), so they know it for a phone, whatever it says of
   * itself. Blocking it takes this away.
   */
  botsPicked?: true
  state: EnginePeerState
  receipt?: string
  pairedAt: number
  /** The invitation this computer joined (the joiner's journal) or that the other computer used (the host's). */
  invitation?: string
  /** The ticket this computer consented to join: kept until `joined`, so a join cut short is repeated with it. */
  ticket?: string
  /**
   * Joiner: how the consented ticket came, kept with it so a repeated join sends the same: `link`, pasted, with the
   * host's short device id the person confirmed; `scan`, from this computer's scanner. Unset on rows from before it
   * was kept, which only ever joined as scans.
   */
  arrival?: 'scan' | 'link'
  /** Joiner: the host's short device id the person confirmed for a pasted ticket (`arrival: link`). */
  confirmed?: string
  /** Addresses the owner added for the other computer (Add address), as routes (every §1.3 owner kind but `ssh`). */
  addresses?: string[]
  /** `ssh`: added over SSH (§3.4); 1a's pairback and recovery skip the row (§3.6). */
  source?: 'ssh' | 'account'
  /** Account and both endpoint keys for an automatic computer link. */
  computerBinding?: string
  /** Joiner: the ticket's non-automatic hints the owner approved at Connect, reused by a repeated join (§1.3). */
  approved?: string[]
  /** Joiner: this computer's routes ticked under "Also share", sent in pairback beside its LAN ones (§1.3). */
  share?: string[]
  /** Host: routes the other computer offered in pairback outside the automatic rule, dialled only after Use. */
  offered?: string[]
  /**
   * How the device last said it can be reached. Its addresses of ways that are on are among `addresses`, and go from
   * there once it says so no more.
   */
  reach?: BridgeReach
  /** The addresses the owner typed: each stays among `addresses` until the owner removes it, whatever the device says. */
  typed?: string[]
  /** The SSH add's journal (§3.4), on rows with `source: "ssh"`. */
  ssh?: EngineSshJournal
  /** The Send link this computer consented to join (1b §5.3), while its outcome is open and until pairback. */
  link?: EngineLink
  /**
   * The one direction this pairing has, when it has only one (`in`: the other computer uses this one, through the
   * grant it holds here; `out`: this computer uses it, through the peer record its helper keeps). Unset: both, as
   * every pairing made before one-way pairing. While the joiner's ceremony runs, `out` means Connect left "Also let
   * <name> use this computer" unticked: no grant is made and no pairback is sent.
   */
  ways?: EngineWays
  /**
   * Joiner, while its ceremony runs: Connect left "Also let <name> use this computer" unticked, so no grant is made
   * and no pairback is sent, whatever the row held before. Cleared once the row is `connected`.
   */
  oneWay?: boolean
  /**
   * The grant this computer stopped serving when the owner removed only that the other computer uses it, until the
   * helper confirms it is gone (`grant.revoke_local`): recovery finishes it, and nothing gives that grant a row again.
   */
  revoking?: string
  /**
   * The other computer no longer accepts this one (it refused it, or said the pairing ended there): only pairing again
   * helps. Cleared once a connection it accepts is up.
   */
  notAccepted?: boolean
  /** It may use this computer and said it doesn't now. */
  inUnused?: boolean
  /** A version up to 387 let its owner stop using a computer it lets in (the row is `in`): it is used again at a start. */
  stoppedUsing?: boolean
  /**
   * This computer stopped using the device (the row is `in` already) and its helper may still keep the peer record:
   * `peer.forget` is repeated until it is gone.
   */
  forgetting?: boolean
  /**
   * The Mousse ID account's binding of the grant this hand-made pairing is let in under now, since the account's grant
   * took the pairing's own one's place in the helper (`ACCOUNT_PHONE` for a phone's, which has none). The account ends
   * that grant, never this computer.
   */
  accountGrant?: string
  /**
   * It may use this computer only because the Mousse ID account let it in: this pairing was made by hand here to use it,
   * and lets it in at the same access. That ends with the account (`accountLeft`); this computer's use of it stays.
   */
  accountOnly?: boolean
  /**
   * Its owner is removing it from this computer's Mousse ID too: `asking` until the server answered, `left` once it is
   * off it. A start goes on with the Remove, so a stop in between never leaves what was paired by hand.
   */
  leaving?: 'asking' | 'left'
  /** The ways the owner turned off for the device, each with what brings it back. */
  waysOff?: EngineWaysOff
  /**
   * The other side ended the pairing. On a row still `removing`, what is left here goes first; on a new consent, it
   * is `ended` again should the join end without pairing.
   */
  ended?: EngineEnded
  /**
   * Removed here while the other computer could not hear it (since when): its helper record stays, and this computer
   * says so on the first connection it makes to it.
   */
  telling?: number
  /**
   * The account's grant, which stood in for this hand-made pairing's own, is gone: the pairing's own is made again,
   * at the access and over the ways it had. Set until the helper made it.
   */
  regrant?: boolean
  /**
   * What the device could do here before this pairing, when this pairing began with another access than that. Devices
   * says so while it is less now (`accessLowered`), until its owner sets the access or dismisses it.
   */
  hadAccess?: AccessPresetFields
  /**
   * When this computer's key was replaced: when, the state the row had, and the old key's grant numbers it held. On
   * a `key_replaced` row, and on a tombstone of the old key.
   */
  retired?: EngineRetired
  /**
   * The last hello proof this computer refused on the pairing, and why (`computerProof.ts` `ProofRefusal`). `computer`:
   * the id it claimed, when that is what was refused (`computer_taken`: another serving pairing is proven by it).
   */
  proofRefused?: ProofRefused
}

export interface ProofRefused {
  reason: string
  at: number
  computer?: ComputerId
}

/** What a row held when this computer's key was replaced, kept off the columns the new key's grants are matched on. */
export interface EngineRetired {
  reason: 'key_replaced'
  at: number
  state: EnginePeerState
  grant?: string
  revoking?: string
}

export type EngineWays = 'in' | 'out'

/** One way turned off for a device: what turning it on again puts back. */
export interface EngineWayOff {
  /** The grant's ways that were on: its way in, and Direct QUIC with the relay's. */
  grant?: GrantWay[]
  /** The owner's addresses of that way, as the row held them. */
  addresses?: string[]
  /** Routes of that way the pairing approved. */
  approved?: string[]
  /** Routes of that way the other computer offered, not used yet. */
  offered?: string[]
  /** Relay destinations that were allowed. */
  relays?: string[]
  /** The row's SSH route. */
  ssh?: true
  /** The change under way, written before the helper is asked, until all of it is done: a start finishes what is left. */
  pending?: 'on' | 'off'
}

export type EngineWaysOff = Partial<Record<DeviceWay, EngineWayOff>>

/** The one direction a pairing has, if only one: a computer added over SSH and a phone never have both. */
export function directionOf(row: Pick<EnginePeerRow, 'deviceKind' | 'source' | 'ssh' | 'ways'>): EngineWays | undefined {
  if (row.deviceKind) return 'in'
  if (row.source === 'ssh') return row.ssh?.routeId ? 'out' : 'in'
  return row.ways
}

/**
 * Whether no pairing made by hand lets the computer of `row` in here: only the Mousse ID account does, or nothing. One
 * its owner paired by hand just to use it, or added over SSH, is such a row too: a refusal by the account ends its level
 * as well.
 */
export const notLetInByHand = (row: EnginePeerRow): boolean =>
  !row.deviceKind && (row.source === 'account' || !!row.accountOnly || directionOf(row) === 'out')

/**
 * A Send link joined from this computer (kind 2): its ticket, and what Connect approved and shares back, kept so a
 * join repeated after a restart sends the same lists. `pending` until the ticket's `PAIRED`: on a row added another
 * way (over SSH) it is a pending link beside the row, whose own columns change only on that `PAIRED` (§3.6).
 */
export interface EngineLink {
  ticket: string
  /** The ticket hash (hex): `join.status` and `join.ack` name the flow by it. */
  ticketHash: string
  invitation: string
  /** The ticket's hints Connect approved (`join {approved}`). */
  approved: string[]
  /** This computer's routes ticked under "Also share"; the row's `share` once paired. */
  share: string[]
  /** When the ticket's invitation ends, in seconds since 1970. */
  expiresAt?: number
  pending: boolean
  /** Connect left "Also let <name> use this computer" unticked: once paired, this computer only uses it. */
  oneWay?: boolean
}

/** What a pairing's row may change after it is saved; `null` deletes a stored value. */
export type EnginePeerChange = Partial<
  Pick<
    EnginePeerRow,
    'endpoint' | 'fingerprint' | 'grant' | 'name' | 'state' | 'receipt' | 'invitation'
  >
> & {
  ticket?: string | null
  arrival?: 'scan' | 'link' | null
  confirmed?: string | null
  source?: 'ssh' | 'account' | null
  computerBinding?: null
  approved?: string[] | null
  share?: string[] | null
  offered?: string[] | null
  reach?: BridgeReach | null
  typed?: string[] | null
  ssh?: EngineSshJournal | null
  link?: EngineLink | null
  ways?: EngineWays | null
  oneWay?: true | null
  revoking?: string | null
  notAccepted?: true | null
  inUnused?: true | null
  stoppedUsing?: true | null
  forgetting?: true | null
  accountGrant?: string | null
  accountOnly?: true | null
  leaving?: 'asking' | 'left' | null
  waysOff?: EngineWaysOff | null
  deviceKind?: EnginePeerRow['deviceKind']
  botsPicked?: true | null
  proofRefused?: ProofRefused | null
  ended?: EngineEnded | null
  telling?: number | null
  regrant?: true | null
  hadAccess?: AccessPresetFields | null
}

/** What a row says of a use that ended, or was never finished ending, once this computer uses the device again. */
export const USED_AGAIN = { stoppedUsing: null, forgetting: null, notAccepted: null } as const

const COLUMNS: Record<keyof EnginePeerChange, string> = {
  endpoint: 'endpoint',
  fingerprint: 'fingerprint',
  grant: 'grant',
  name: 'name',
  state: 'state',
  receipt: 'receipt',
  invitation: 'invitation',
  ticket: 'ticket',
  arrival: 'arrival',
  confirmed: 'confirmed',
  source: 'source',
  computerBinding: 'computer_binding',
  approved: 'approved',
  share: 'share',
  offered: 'offered',
  reach: 'reach',
  typed: 'typed',
  ssh: 'ssh',
  link: 'link',
  ways: 'ways',
  oneWay: 'one_way',
  revoking: 'revoking',
  notAccepted: 'not_accepted',
  inUnused: 'in_unused',
  stoppedUsing: 'stopped_using',
  forgetting: 'forgetting',
  accountGrant: 'account_grant',
  accountOnly: 'account_only',
  leaving: 'leaving',
  waysOff: 'ways_off',
  deviceKind: 'device_kind',
  botsPicked: 'bots_picked',
  proofRefused: 'proof_refused',
  ended: 'ended',
  telling: 'telling',
  regrant: 'regrant',
  hadAccess: 'had_access'
}

/** Columns kept as JSON text; an empty list or object is stored as NULL. */
const JSON_COLUMNS = new Set<keyof EnginePeerChange>(['approved', 'share', 'offered', 'reach', 'typed', 'ssh', 'link', 'proofRefused', 'waysOff', 'ended', 'hadAccess'])

/** A change's value as its column stores it. */
function columnValue(key: keyof EnginePeerChange, value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (JSON_COLUMNS.has(key)) return Object.keys(value).length ? JSON.stringify(value) : null
  return String(value)
}

/** Columns a table from an earlier slice may lack, added when the store opens. */
const ADDED_COLUMNS = [
  'device_kind',
  'bots_picked',
  'computer_binding',
  'device_key',
  'invitation',
  'ticket',
  'arrival',
  'confirmed',
  'addresses',
  'source',
  'approved',
  'share',
  'offered',
  'ssh',
  'link',
  'ways',
  'one_way',
  'revoking',
  'retired',
  'own_enrollment',
  'computer',
  'proof_refused',
  'not_accepted',
  'in_unused',
  'stopped_using',
  'forgetting',
  'account_grant',
  'account_only',
  'leaving',
  'ways_off',
  'reach',
  'typed',
  'ended',
  'telling',
  'regrant',
  'had_access'
]

export const isServingState = (state: EnginePeerState): boolean =>
  state !== 'removing' && state !== 'removed' && state !== 'key_replaced' && state !== 'replaced' && state !== 'ended'
/** The states of a pairing that is made: at least one side lets the other in. */
export const isPairedState = (state: EnginePeerState | undefined): boolean =>
  state === 'joined' || state === 'granted' || state === 'awaiting_pairback' || state === 'connected' || state === 'ssh_granted'
/** A row that is paired has not ended. */
const whenPaired = (change: EnginePeerChange): EnginePeerChange =>
  isPairedState(change.state) ? { ...change, ended: null } : change
/** The states `isServingState` refuses, as an SQL list. */
const NOT_SERVING = "'removing','removed','key_replaced','replaced','ended'"

/** The owner's Allow on one Pair with IP request (`EnginePeerStore.directChoice`). */
export interface EngineDirectChoice {
  request: string
  invitation: string
  identity: string
  name: string
  /** The level picked; none when Allow named none (the device takes the level its role was sent for). */
  access?: AccessPresetFields
  /** The grant its enrollment made, once enrolled. */
  grant?: string
}

function directChoiceOf(row: Record<string, unknown> | undefined): EngineDirectChoice | undefined {
  if (!row) return undefined
  let access: AccessPresetFields | undefined
  try {
    access = typeof row.access === 'string' ? (JSON.parse(row.access) as AccessPresetFields) : undefined
  } catch {
    access = undefined
  }
  return {
    request: String(row.request),
    invitation: String(row.invitation),
    identity: String(row.identity),
    name: String(row.name),
    ...(access ? { access } : {}),
    ...(typeof row.grant === 'string' ? { grant: row.grant } : {})
  }
}

/**
 * The engine's rows in this profile's `net.db`: one per pairing (`net_engine_peers`). They live in `net/`, so Start over
 * moves them aside with the rest of the network.
 */
/** The desktop projection of paired and account grants. A row's local id names one pairing incarnation. */
export class DeviceRegistry {
  static keyOf(identity: string): ComputerId | undefined {
    if (!/^[0-9a-f]{64}$/i.test(identity)) return undefined
    try {
      return computerIdOf(Buffer.from(identity, 'hex'))
    } catch {
      return undefined
    }
  }

  static deviceKey(row: Pick<EnginePeerRow, 'endpoint' | 'localId'>): string {
    return DeviceRegistry.keyOf(row.endpoint) ?? row.localId
  }

  deviceKey(node: NodeId): string {
    const row = this.get(node)
    return row ? DeviceRegistry.deviceKey(row) : node
  }

  /** Whether this profile keeps a pairing `node`, serving or not and with networking off too; a removed one's tombstone is none. */
  static keeps(db: NetDatabase, node: NodeId): boolean {
    return !!db.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_engine_peers'").get() &&
      !!db.database.prepare("SELECT 1 FROM net_engine_peers WHERE local_id=? AND state<>'removed'").get(node)
  }

  /** Every serving pairing with a device, the newest first. */
  pairings(key: string): NodeId[] {
    const rows = this.db.database
      .prepare(`SELECT local_id FROM net_engine_peers WHERE device_key=? AND state NOT IN (${NOT_SERVING}) ORDER BY paired_at DESC`)
      .all(key) as Array<{ local_id: NodeId }>
    return rows.map((row) => row.local_id)
  }

  /** Called once a policy kept for a device moved to another id (`prune`). */
  policyMoved?: () => void

  constructor(private readonly db: NetDatabase) {
    db.transaction(() => {
      db.database.exec(
        'CREATE TABLE IF NOT EXISTS net_engine_peers(local_id TEXT PRIMARY KEY,endpoint TEXT NOT NULL,fingerprint TEXT NOT NULL,grant TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,paired_at INTEGER NOT NULL,invitation TEXT,ticket TEXT,arrival TEXT,confirmed TEXT,addresses TEXT,source TEXT,approved TEXT,share TEXT,offered TEXT,ssh TEXT,link TEXT,ways TEXT,one_way TEXT,revoking TEXT,retired TEXT) STRICT; CREATE TABLE IF NOT EXISTS net_engine_pending_access(invitation TEXT PRIMARY KEY,local_id TEXT NOT NULL,had_access TEXT) STRICT; CREATE TABLE IF NOT EXISTS net_engine_direct_choices(request TEXT PRIMARY KEY,invitation TEXT NOT NULL,identity TEXT NOT NULL,name TEXT NOT NULL,access TEXT,grant TEXT) STRICT'
      )
      // A table from before the journal or address columns gets them.
      const columns = new Set(
        db.database
          .prepare('PRAGMA table_info(net_engine_peers)')
          .all()
          .map((row) => String(row.name))
      )
      for (const column of ADDED_COLUMNS)
        if (!columns.has(column))
          db.database.exec(`ALTER TABLE net_engine_peers ADD COLUMN ${column} TEXT`)
      if (!db.database.prepare('PRAGMA table_info(net_engine_pending_access)').all().some((row) => row.name === 'had_access')) {
        db.database.exec('ALTER TABLE net_engine_pending_access ADD COLUMN had_access TEXT')
        this.capKeptBlocks()
      }
      // One column said both that a row is a phone and whether the owner had answered about its bots.
      if (columns.has('phone_bots')) {
        db.database.exec("UPDATE net_engine_peers SET device_kind='phone',bots_picked=CASE phone_bots WHEN 'saved' THEN 'true' END WHERE phone_bots IN ('pending','saved')")
        db.database.exec('ALTER TABLE net_engine_peers DROP COLUMN phone_bots')
      }
      // A computer the Mousse ID links is linked both ways while it is on the account. A build before that let its owner
      // stop one way, or remove it: the row is a whole link again, and a removed one is swept and written anew from the
      // account's list.
      db.database.exec(
        'UPDATE net_engine_peers SET ways=NULL,in_unused=NULL,forgetting=NULL,telling=NULL WHERE computer_binding IS NOT NULL'
      )
      // An earlier build let such a computer work on threads here with nothing saved, and there is no such default any
      // more: what it may do is saved, once. The table of that build has `kept_out`, or no `in_unused` yet.
      if (columns.has('kept_out') || !columns.has('in_unused')) this.saveLinkedLevels()
      for (const column of ['kept_out', 'out_ended'])
        if (columns.has(column)) db.database.exec(`ALTER TABLE net_engine_peers DROP COLUMN ${column}`)
      if (!columns.has('device_key')) {
        const write = db.database.prepare('UPDATE net_engine_peers SET device_key=? WHERE local_id=?')
        for (const row of db.database.prepare('SELECT endpoint,local_id FROM net_engine_peers').all()) {
          write.run(DeviceRegistry.keyOf(String(row.endpoint)) ?? row.local_id, row.local_id)
        }
      }
      db.database.exec('CREATE INDEX IF NOT EXISTS net_engine_peers_device ON net_engine_peers(device_key)')
      // Rows from before enrollments get one each, before any hello signs it.
      const unenrolled = db.database
        .prepare('SELECT local_id FROM net_engine_peers WHERE own_enrollment IS NULL')
        .all()
      for (const row of unenrolled)
        db.database
          .prepare('UPDATE net_engine_peers SET own_enrollment=? WHERE local_id=?')
          .run(newEnrollment(), String(row.local_id))
      // At most one serving row per computer (`computers.ts` checks first; this is the backstop).
      // Built again at each open: the states that serve may change with a build (`replaced`), and an index from an older
      // one would keep the old list.
      db.database.exec('DROP INDEX IF EXISTS net_engine_peers_computer')
      db.database.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS net_engine_peers_computer ON net_engine_peers(computer) WHERE computer IS NOT NULL AND state NOT IN (${NOT_SERVING})`
      )
      // A join from a device this computer is already paired with, sent and not answered yet: what resumes it at a start.
      db.database.exec(
        'CREATE TABLE IF NOT EXISTS net_engine_pending_joins(invitation TEXT PRIMARY KEY,endpoint TEXT NOT NULL,older TEXT NOT NULL,journal TEXT NOT NULL) STRICT'
      )
      // Names of the computers this one has proven, for display only, never routing; kept after Remove.
      db.database.exec(
        'CREATE TABLE IF NOT EXISTS known_computers(computer TEXT PRIMARY KEY,name TEXT NOT NULL,last_seen INTEGER NOT NULL) STRICT'
      )
      // A store from before the table: every computer already proven here is known by its newest pairing's name, so
      // removing it before its next hello still leaves its name. Its time is that pairing's, not a later proof's.
      db.database.exec(
        'INSERT OR IGNORE INTO known_computers SELECT computer,name,paired_at FROM net_engine_peers WHERE computer IS NOT NULL ORDER BY paired_at DESC,rowid DESC'
      )
    })
  }

  /**
   * Saves a pairing; a new one gets a fresh local id. `reservedFor`: the row of the device that invitation let in
   * takes the id `pendingAccess` reserved for it (and the access saved under it), released in the same transaction,
   * so a stop at any point leaves either the reservation or the row.
   *
   * A device whose last pairing the other side ended comes back under that pairing's id, with what was kept for it
   * (its access, nickname and thread references). The grant that pairing still held here goes on being revoked.
   *
   * Any other device this one was already paired with keeps the access it had (`earlierAccess`), unless some was picked
   * for this pairing.
   */
  add(
    row: Omit<EnginePeerRow, 'localId' | 'ownEnrollment'> & { localId?: NodeId },
    reservedFor?: string,
    older?: NodeId
  ): EnginePeerRow {
    let saved: EnginePeerRow = { ...row, localId: row.localId ?? newId('node'), ownEnrollment: newEnrollment() }
    this.db.transaction(() => {
      this.db.charge(1)
      const earlier = older && this.hasAccess(older) ? older : this.earlierAccess(row.endpoint)
      const reserved = reservedFor ? this.reserved(reservedFor) : undefined
      const back = row.localId ? undefined : this.endedRow(row.endpoint)
      const lost = reserved && !back ? this.lostAccess(reserved) : undefined
      if (back) {
        const held = back.grant || back.revoking
        saved = {
          ...saved,
          localId: back.localId,
          ...(held && held !== saved.grant ? { revoking: held } : {}),
          ...(back.deviceKind ? { deviceKind: back.deviceKind } : {}),
          ...(back.botsPicked ? { botsPicked: true as const } : {})
        }
        this.db.database.prepare('DELETE FROM net_engine_peers WHERE local_id=?').run(back.localId)
      }
      if (reserved) {
        if (!back) saved = { ...saved, localId: reserved }
        else if (this.db.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_node_policy'").get())
          this.db.database.prepare('DELETE FROM net_node_policy WHERE node=?').run(reserved)
        this.db.database.prepare('DELETE FROM net_engine_pending_access WHERE invitation=?').run(reservedFor!)
      }
      this.db.database
        .prepare(
          'INSERT INTO net_engine_peers(local_id,endpoint,fingerprint,grant,name,state,receipt,paired_at,invitation,ticket,arrival,confirmed,addresses,source,approved,share,offered,ssh,link,ways,one_way,revoking,own_enrollment,device_key,computer_binding) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          saved.localId,
          saved.endpoint,
          saved.fingerprint,
          saved.grant,
          saved.name,
          saved.state,
          saved.receipt ?? null,
          saved.pairedAt,
          saved.invitation ?? null,
          saved.ticket ?? null,
          saved.arrival ?? null,
          saved.confirmed ?? null,
          saved.addresses?.length ? JSON.stringify(saved.addresses) : null,
          saved.source ?? null,
          columnValue('approved', saved.approved),
          columnValue('share', saved.share),
          columnValue('offered', saved.offered),
          columnValue('ssh', saved.ssh),
          columnValue('link', saved.link),
          saved.ways ?? null,
          columnValue('oneWay', saved.oneWay || null),
          saved.revoking ?? null,
          saved.ownEnrollment,
          DeviceRegistry.deviceKey(saved),
          saved.computerBinding ?? null
        )
      if (back) {
        // Until it is paired, what ended it stays: a join that ends without pairing gives the row back as it was.
        const change: EnginePeerChange = {
          ...(back.deviceKind ? { deviceKind: back.deviceKind } : {}),
          ...(back.botsPicked ? { botsPicked: true as const } : {}),
          ...(back.hadAccess ? { hadAccess: back.hadAccess } : {}),
          ...(isPairedState(saved.state) ? {} : { ended: back.ended })
        }
        // A pairing made now proves its computer itself, which may have started over as a new one.
        if (back.computer && !isPairedState(saved.state))
          this.db.database.prepare('UPDATE net_engine_peers SET computer=? WHERE local_id=?').run(back.computer, saved.localId)
        this.update(saved.localId, change)
        saved = this.get(saved.localId)!
      }
      if (lost) {
        this.update(saved.localId, { hadAccess: lost })
        saved = this.get(saved.localId)!
      }
      if (earlier && earlier !== saved.localId) {
        this.carryAccess(earlier, saved.localId)
        saved = this.get(saved.localId)!
      }
      if (isPairedState(saved.state)) this.pairedAgain(saved.endpoint, saved.localId)
    })
    return saved
  }

  /**
   * A store from before levels were kept: what stayed of a blocked Mousse ID computer has all its settings, also when its
   * owner removed it, and nothing says which it was. So none of them comes back with more than the default, and one its
   * owner gave less stays at that. The blocks stay.
   */
  private capKeptBlocks(): void {
    if (!this.hasPolicies()) return
    const kept = this.db.database
      .prepare(
        "SELECT node FROM net_node_policy WHERE blocked=1 AND node IN (SELECT local_id FROM net_engine_pending_access WHERE invitation LIKE 'account:computer:%')"
      )
      .all()
    for (const { node } of kept) this.capLevel(node as NodeId)
  }

  /** Saves the default for each computer the Mousse ID links that has no level saved, so a sign-out keeps it. */
  private saveLinkedLevels(): void {
    if (!this.hasPolicies()) return
    const { fields } = accessPreset('work')
    this.db.database
      .prepare(
        `INSERT OR IGNORE INTO net_node_policy(node,blocked,max_permission_mode,terminal,editor,agent_reach,work,created_at) SELECT local_id,0,?,0,0,?,1,paired_at FROM net_engine_peers WHERE computer_binding IS NOT NULL AND state NOT IN (${NOT_SERVING})`
      )
      .run(fields.maxPermissionMode, fields.agentReach)
  }

  /** The access saved for `node` gets no more than the default. What its owner gave less stays at that, and a block stays. */
  capLevel(node: NodeId): void {
    if (!this.hasAccess(node)) return
    const { fields } = accessPreset('work')
    const { maxPermissionMode, agentReach } = this.savedAccess(node)!
    this.db.database
      .prepare('UPDATE net_node_policy SET max_permission_mode=?,terminal=0,editor=0,agent_reach=? WHERE node=?')
      .run(narrowPermissionMode(maxPermissionMode, fields.maxPermissionMode), agentReach === 'all' ? fields.agentReach : agentReach, node)
    this.db.afterCommit(() => this.policyMoved?.())
  }

  /**
   * The Mousse ID account's request of the computer `endpoint` was refused or blocked: what its owner chose for it before
   * is over, whether or not it was let in. The row the account made goes only once the helper has forgotten that computer,
   * one that computer's own sign-out ended stays, and so does a pairing made by hand only to use it: the next one made by
   * hand takes up what any of them has, which from here on is no more than the default.
   */
  forgetLevel(endpoint: string): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.forgetKeptLevel(endpoint)
      for (const row of this.all()) {
        if (row.endpoint !== endpoint || !notLetInByHand(row) || !this.hasAccess(row.localId)) continue
        this.capLevel(row.localId)
        this.update(row.localId, { hadAccess: null })
      }
    })
  }

  /** What is kept of a computer for the account gets no more than the default. What its owner gave less, and a block, stay. */
  private capKeptLevel(endpoint: string): void {
    const key = computerReservation(endpoint)
    const kept = this.reserved(key)
    if (!kept || !this.hasAccess(kept)) return
    this.db.charge(1)
    this.capLevel(kept)
    this.db.database.prepare('UPDATE net_engine_pending_access SET had_access=NULL WHERE invitation=?').run(key)
  }

  /** A computer was removed: what is kept of it for the account is no level, only its owner's block. */
  private forgetKeptLevel(endpoint: string): void {
    const key = computerReservation(endpoint)
    const kept = this.reserved(key)
    if (!kept || !this.hasAccess(kept)) return
    this.db.charge(1)
    if (this.db.database.prepare('SELECT blocked FROM net_node_policy WHERE node=?').get(kept)?.blocked === 1) {
      const { fields } = accessPreset('work')
      this.db.database
        .prepare('UPDATE net_node_policy SET max_permission_mode=?,terminal=0,editor=0,agent_reach=?,work=1 WHERE node=?')
        .run(fields.maxPermissionMode, fields.agentReach, kept)
      this.db.database.prepare('UPDATE net_engine_pending_access SET had_access=NULL WHERE invitation=?').run(key)
    } else this.dropPendingAccess((reservation) => reservation === key)
    this.db.afterCommit(() => this.policyMoved?.())
  }

  /** Whether an access was saved for `localId`; without one it has the default. */
  hasAccess(localId: NodeId): boolean {
    return this.hasPolicies() && !!this.db.database.prepare('SELECT 1 FROM net_node_policy WHERE node=?').get(localId)
  }
  private hasPolicies(): boolean {
    return !!this.db.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_node_policy'").get()
  }

  /**
   * The id under which the access of the device `endpoint` is kept here, for a new pairing with it: its pairing now, else
   * the newest one that ended without its owner removing it (its own side did, this computer's network key was replaced,
   * or it left the Mousse ID account). `endpoint` is the key the device proves on every connection, so this never finds
   * another device's, whatever its name or address; and Remove deletes what was kept, so it never finds a removed one's.
   */
  earlierAccess(endpoint: string): NodeId | undefined {
    if (!endpoint) return undefined
    const rows = this.all()
      .filter((row) => row.endpoint === endpoint && row.state !== 'removed' && row.state !== 'replaced' && (row.state !== 'removing' || row.ended) && this.hasAccess(row.localId))
      .sort((a, b) => Number(isServingState(b.state)) - Number(isServingState(a.state)) || b.pairedAt - a.pairedAt)
    if (rows[0]) return rows[0].localId
    const reserved = this.reserved(computerReservation(endpoint))
    return reserved && this.hasAccess(reserved) ? reserved : undefined
  }

  /**
   * Gives the pairing `to` the access saved for `from`, an earlier pairing the caller knows is the same device's, when none
   * was picked for `to`. One that was picked stands, and `to` notes what the device had before (`hadAccess`). `byHand`:
   * its owner paired with it now, which ends a block of before.
   */
  carryAccess(from: NodeId, to: NodeId, byHand = false): void {
    if (!this.hasAccess(from)) return
    this.db.transaction(() => {
      this.db.charge(1)
      const picked = this.hasAccess(to)
      const had = this.lostAccess(to) ?? this.lostAccess(from) ?? (picked ? this.savedAccess(from) : undefined)
      if (!picked) {
        this.db.database
          .prepare(
            `INSERT INTO net_node_policy(node,blocked,max_permission_mode,terminal,editor,bots,agent_reach,work,created_at) SELECT ?,${byHand ? '0' : 'blocked'},max_permission_mode,terminal,editor,bots,agent_reach,work,created_at FROM net_node_policy WHERE node=?`
          )
          .run(to, from)
        this.db.afterCommit(() => this.policyMoved?.())
      }
      if (had) this.update(to, { hadAccess: had })
    })
  }

  /**
   * The row `localId`, which waited for the answer to an add over SSH, becomes that computer's, with the access its owner
   * chose for it before and no block of then. One write: a row still waiting has no computer's access, as the next answer
   * may be another one's. Answers undefined when it no longer waits.
   */
  addedOverSsh(localId: NodeId, change: EnginePeerChange & { endpoint: string }): EnginePeerRow | undefined {
    return this.db.transaction(() => {
      if (this.get(localId)?.state !== 'ssh_requested') return undefined
      const earlier = this.earlierAccess(change.endpoint)
      if (earlier) this.carryAccess(earlier, localId, true)
      return this.advance(localId, ['ssh_requested'], change)
    })
  }

  /**
   * What the device of `localId` (a pairing, or an id kept for it) could do before and cannot now, until its owner reads
   * it or sets the access anew. A later pairing goes on saying this one, not a level in between.
   */
  lostAccess(localId: NodeId): AccessPresetFields | undefined {
    const kept = this.db.database.prepare('SELECT had_access FROM net_engine_pending_access WHERE local_id=?').get(localId)?.had_access
    const had = this.get(localId)?.hadAccess ?? (typeof kept === 'string' ? (JSON.parse(kept) as AccessPresetFields) : undefined)
    const now = this.savedAccess(localId)
    return had && (!now || accessLowered(had, now)) ? had : undefined
  }

  /** The access saved for `localId`, as an access choice sets it; undefined when none was. */
  savedAccess(localId: NodeId): AccessPresetFields | undefined {
    if (!this.hasAccess(localId)) return undefined
    const row = this.db.database.prepare('SELECT max_permission_mode,terminal,editor,agent_reach,work FROM net_node_policy WHERE node=?').get(localId)!
    return {
      work: row.work === 1,
      terminal: row.terminal === 1,
      editor: row.editor === 1,
      maxPermissionMode: normalizePermissionMode(row.max_permission_mode),
      agentReach: isAgentReach(row.agent_reach) ? row.agent_reach : 'none'
    }
  }

  /** The pairing with `endpoint` that the other side ended, whether or not what it left here is gone yet. */
  endedRow(endpoint: string): (EnginePeerRow & { computer?: ComputerId }) | undefined {
    if (!endpoint) return undefined
    const row = this.all().find((other) => other.endpoint === endpoint && !!other.ended && (other.state === 'ended' || other.state === 'removing'))
    const computer = row && this.computerColumn(row.localId)
    return row && { ...row, ...(computer ? { computer } : {}) }
  }

  /**
   * The device `endpoint` is paired (again): this computer owes it no word of an earlier removal. `ended`: the row
   * takes up one the other side ended, whose computer is proven again.
   */
  private pairedAgain(endpoint: string, localId: NodeId, ended = false): void {
    if (ended) this.db.database.prepare('UPDATE net_engine_peers SET computer=NULL WHERE local_id=?').run(localId)
    if (!endpoint) return
    this.db.database
      .prepare("UPDATE net_engine_peers SET telling=NULL WHERE endpoint=? AND local_id!=? AND telling IS NOT NULL")
      .run(endpoint, localId)
  }

  /** Removed pairings whose other computer has not heard so, and which this computer is not pairing with again. */
  owedTelling(): EnginePeerRow[] {
    const rows = this.all()
    const serving = new Set(rows.filter((row) => isServingState(row.state)).map((row) => row.endpoint))
    return rows.filter((row) => row.state === 'removed' && row.telling !== undefined && !serving.has(row.endpoint))
  }

  /** The owed one for `endpoint`, if any. */
  toldNext(endpoint: string): EnginePeerRow | undefined {
    return this.owedTelling().find((row) => row.endpoint === endpoint)
  }

  /** Asked several times for every call and every batch of a live view, so it is prepared once. */
  private byLocalId?: StatementSync
  get(localId: NodeId): EnginePeerRow | undefined {
    this.byLocalId ??= this.db.database.prepare('SELECT * FROM net_engine_peers WHERE local_id=?')
    const row = this.byLocalId.get(localId)
    return row ? toRow(row) : undefined
  }

  all(): EnginePeerRow[] {
    return this.db.database
      .prepare('SELECT * FROM net_engine_peers ORDER BY paired_at')
      .all()
      .map(toRow)
  }

  serving(localId: NodeId): EnginePeerRow | undefined {
    const row = this.get(localId)
    return row && isServingState(row.state) ? row : undefined
  }

  /** The serving pairing with the helper identity `endpoint`. */
  byEndpoint(endpoint: string): EnginePeerRow | undefined {
    return this.all().find((row) => row.endpoint === endpoint && isServingState(row.state))
  }

  /** A helper's inbound grant identifies exactly one pairing. Outbound dials carry only the endpoint. */
  connectionPeer(endpoint: string, grant?: string, requested?: NodeId): EnginePeerRow | undefined {
    const rows = this.all().filter(row => row.endpoint === endpoint && isServingState(row.state))
    if (grant !== undefined) {
      const matches = rows.filter(row => row.grant === grant)
      return matches.length === 1 ? matches[0] : undefined
    }
    if (requested) return rows.find(row => row.localId === requested)
    return rows.find(row => row.state === 'connected' && !row.deviceKind && row.ways !== 'in' &&
      this.computerColumn(row.localId)) ?? rows[0]
  }

  /** Saves the addresses the user added for a pairing (empty: none). */
  setAddresses(localId: NodeId, addresses: string[]): EnginePeerRow | undefined {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare('UPDATE net_engine_peers SET addresses=? WHERE local_id=?')
        .run(addresses.length ? JSON.stringify(addresses) : null, localId)
    })
    return this.get(localId)
  }

  setState(localId: NodeId, state: EnginePeerState): void {
    this.update(localId, { state })
  }

  /** Changes a pairing's row (a step of its ceremony). */
  update(localId: NodeId, given: EnginePeerChange): EnginePeerRow | undefined {
    const change = whenPaired(given)
    const before = isPairedState(change.state) ? this.get(localId) : undefined
    const keys = (Object.keys(change) as (keyof EnginePeerChange)[]).filter(
      (key) => change[key] !== undefined
    )
    const deviceKey = change.endpoint !== undefined ? DeviceRegistry.keyOf(change.endpoint) ?? localId : undefined
    const sets = keys.map((key) => `${COLUMNS[key]}=?`)
    const values = keys.map((key) => columnValue(key, change[key]))
    if (deviceKey !== undefined) {
      sets.push('device_key=?')
      values.push(deviceKey)
    }
    if (sets.length)
      this.db.transaction(() => {
        this.db.charge(1)
        this.db.database
          .prepare(
            `UPDATE net_engine_peers SET ${sets.join(',')} WHERE local_id=?`
          )
          .run(...values, localId)
        if (isPairedState(change.state)) this.pairedAgain(this.get(localId)?.endpoint ?? '', localId, !!before?.ended)
      })
    return this.get(localId)
  }

  /**
   * Changes a pairing's row only while it is in one of the states `from` (a step that ran while a removal or another
   * step moved the row on writes nothing). Answers the row, or undefined when it had moved on.
   */
  advance(
    localId: NodeId,
    from: readonly EnginePeerState[],
    given: EnginePeerChange
  ): EnginePeerRow | undefined {
    const change = whenPaired(given)
    const before = isPairedState(change.state) ? this.get(localId) : undefined
    const keys = (Object.keys(change) as (keyof EnginePeerChange)[]).filter(
      (key) => change[key] !== undefined
    )
    const deviceKey = change.endpoint !== undefined ? DeviceRegistry.keyOf(change.endpoint) ?? localId : undefined
    const sets = keys.map((key) => `${COLUMNS[key]}=?`)
    const values = keys.map((key) => columnValue(key, change[key]))
    if (deviceKey !== undefined) {
      sets.push('device_key=?')
      values.push(deviceKey)
    }
    let changed = false
    this.db.transaction(() => {
      this.db.charge(1)
      changed =
        this.db.database
          .prepare(
            `UPDATE net_engine_peers SET ${sets.join(',')} WHERE local_id=? AND state IN (${from.map(() => '?').join(',')})`
          )
          .run(...values, localId, ...from).changes > 0
      if (changed && isPairedState(change.state)) this.pairedAgain(this.get(localId)?.endpoint ?? '', localId, !!before?.ended)
    })
    return changed ? this.get(localId) : undefined
  }

  /**
   * `replace`'s commit: the older pairing stops serving (`replaced`) and the ceremony's fresh row is written, in one
   * transaction, with the join's journal (if any) gone in the same write. A stop on either side of it leaves either
   * the old pairing serving with the journal to resume, or the new row with the old one to finish.
   */
  replaceWith(
    older: NodeId | undefined,
    row: Omit<EnginePeerRow, 'localId' | 'ownEnrollment'> & { localId?: NodeId },
    options: { reservedFor?: string; journal?: string } = {}
  ): EnginePeerRow {
    let saved!: EnginePeerRow
    this.db.transaction(() => {
      if (older) {
        this.db.charge(1)
        const fenced = this.db.database
          .prepare(`UPDATE net_engine_peers SET state='replaced' WHERE local_id=? AND state NOT IN (${NOT_SERVING})`)
          .run(older).changes
        // The older pairing changed meanwhile (removed, or another ceremony replaced it): nothing is written.
        if (fenced !== 1) throw new NetError('cancelled', 'The pairing changed meanwhile.')
      }
      const previous = older ? this.get(older) : undefined
      if (options.journal) this.db.database.prepare('DELETE FROM net_engine_pending_joins WHERE invitation=?').run(options.journal)
      saved = this.add(row, options.reservedFor, older)
      if (previous && DeviceRegistry.deviceKey(previous) === DeviceRegistry.deviceKey(saved) && previous.deviceKind) {
        saved = this.update(saved.localId, { deviceKind: previous.deviceKind, ...(previous.botsPicked ? { botsPicked: true as const } : {}) })!
      }
      // What its owner typed of the addresses it takes over is still that.
      const typed = previous?.typed?.filter((route) => saved.addresses?.includes(route))
      if (typed?.length) saved = this.update(saved.localId, { typed })!
    })
    return saved
  }

  /** Journals a join sent to a device this computer is already paired with (`older`), until its outcome. */
  journalJoin(invitation: string, endpoint: string, older: NodeId, journal: Record<string, unknown>): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare('INSERT OR REPLACE INTO net_engine_pending_joins VALUES(?,?,?,?)')
        .run(invitation, endpoint, older, JSON.stringify(journal))
    })
  }

  /** Drops a join's journal (answered, or ended without pairing). */
  dropJournal(invitation: string): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database.prepare('DELETE FROM net_engine_pending_joins WHERE invitation=?').run(invitation)
    })
  }

  /** The joins journaled and not answered, to resume at a start. */
  journaledJoins(): Array<{ invitation: string; endpoint: string; older: NodeId; journal: Record<string, unknown> }> {
    return this.db.database
      .prepare('SELECT * FROM net_engine_pending_joins')
      .all()
      .map((row) => {
        let journal: Record<string, unknown> = {}
        try {
          journal = JSON.parse(String(row.journal)) as Record<string, unknown>
        } catch {
          // Unreadable: resumed with what the row says alone.
        }
        return { invitation: String(row.invitation), endpoint: String(row.endpoint), older: row.older as NodeId, journal }
      })
  }

  /**
   * Deletes a row that never served (a consented link whose join ended without pairing): nothing else holds it. One
   * that took up a pairing the other side ended is that again, once what the join left is gone (`removing`).
   */
  forgetUnpaired(localId: NodeId): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare("UPDATE net_engine_peers SET state='removing' WHERE local_id=? AND state='consented' AND grant='' AND ended IS NOT NULL")
        .run(localId)
      const gone = this.db.database
        .prepare("DELETE FROM net_engine_peers WHERE local_id=? AND state='consented' AND grant=''")
        .run(localId).changes
      // Its copy of the access an earlier pairing had; that one's own stays where it was.
      if (gone && this.hasAccess(localId)) {
        this.db.database.prepare('DELETE FROM net_node_policy WHERE node=?').run(localId)
        this.db.afterCommit(() => this.policyMoved?.())
      }
    })
  }

  /**
   * The local id the row of the device let in by `invitation` will take, made when the owner picked its access, so
   * that access is saved under that id before the helper saves the grant (and before any connection is served).
   * Kept until the row exists, so a row written at the next start (an owed grant) takes the same id.
   */
  pendingAccess(invitation: string): NodeId {
    const held = this.reserved(invitation)
    if (held) return held
    const localId = newId('node')
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare('INSERT INTO net_engine_pending_access(invitation,local_id) VALUES(?,?)')
        .run(invitation, localId)
    })
    return localId
  }

  /** The id `pendingAccess` reserved for `invitation`, if any (it stays reserved). */
  reserved(invitation: string | undefined): NodeId | undefined {
    if (!invitation) return undefined
    const held = this.db.database
      .prepare('SELECT local_id FROM net_engine_pending_access WHERE invitation=?')
      .get(invitation)?.local_id
    return typeof held === 'string' ? (held as NodeId) : undefined
  }

  /**
   * Changes a pairing's row and releases the id reserved for `invitation` in one transaction (a row that existed
   * before the invitation took its access already). Answers the row.
   */
  updateReleasing(localId: NodeId, change: EnginePeerChange, invitation: string | undefined): EnginePeerRow | undefined {
    this.db.transaction(() => {
      const previous = change.grant !== undefined ? this.get(localId)?.grant : undefined
      if (previous && previous !== change.grant) {
        // The old grant's readers and saved calls disappear in the same commit as its replacement.
        this.db.charge(16)
        this.dropRows(localId, true)
      }
      this.update(localId, change)
      if (invitation) {
        this.db.charge(1)
        this.db.database.prepare('DELETE FROM net_engine_pending_access WHERE invitation=?').run(invitation)
      }
    })
    return this.get(localId)
  }

  /**
   * Drops expired invitation reservations after startup recovery. Account Allows and computer blocks survive
   * until the helper verifies its account list.
   */
  clearPendingAccess(): void {
    if (!this.db.database.prepare('SELECT 1 FROM net_engine_pending_access LIMIT 1').get()) return
    this.db.transaction(() => this.dropPendingAccess((key) => !key.startsWith('account:')))
  }

  /** What is kept of the device of `localId` for its next automatic pairing (a block, bots Off) goes. */
  dropKeptAccess(localId: NodeId): void {
    const row = this.get(localId)
    if (!row) return
    const keys = new Set([computerReservation(row.endpoint)])
    for (const other of this.all())
      if (other.endpoint === row.endpoint)
        for (const binding of [other.computerBinding, other.accountGrant]) if (binding) keys.add(computerReservation(binding))
    if (![...keys].some((key) => this.reserved(key))) return
    this.db.transaction(() => this.dropPendingAccess((key) => keys.has(key)))
  }

  dropAccountReservation(key: string): void {
    this.db.transaction(() => this.dropPendingAccess((reservation) => reservation === key))
  }

  /** Releases reservations and their unused policies in the caller's transaction. */
  private dropPendingAccess(accept = (_key: string) => true): void {
    const database = this.db.database
    const held = database.prepare('SELECT invitation,local_id FROM net_engine_pending_access').all()
      .filter((row) => accept(String(row.invitation)))
    if (!held.length) return
    {
      this.db.charge(1)
      const hasPolicy = !!database
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_node_policy'")
        .get()
      const drop = database.prepare('DELETE FROM net_engine_pending_access WHERE invitation=?')
      for (const row of held) {
        const localId = String(row.local_id)
        const used = database.prepare('SELECT 1 FROM net_engine_peers WHERE local_id=?').get(localId)
        if (!used && hasPolicy) database.prepare('DELETE FROM net_node_policy WHERE node=?').run(localId)
        drop.run(row.invitation)
      }
    }
  }

  // ---------------------------------------------------------------- Pair with IP: the owner's answer per request

  /**
   * The owner's Allow on a Pair with IP request, kept on disk from the moment it is sent until its grant commits or
   * the request ends: the name and access picked, and the grant once the helper enrolled it. Nothing sweeps it at a
   * start, so a restart between enrollment and commit keeps it.
   */
  directChoice(request: string): EngineDirectChoice | undefined {
    return directChoiceOf(
      this.db.database.prepare('SELECT * FROM net_engine_direct_choices WHERE request=?').get(request)
    )
  }

  /** The Allow on `invitation` from `identity`, the device the helper enrolled. */
  directChoiceFor(invitation: string, identity: string): EngineDirectChoice | undefined {
    return directChoiceOf(
      this.db.database
        .prepare('SELECT * FROM net_engine_direct_choices WHERE invitation=? AND identity=?')
        .get(invitation, identity)
    )
  }

  /** The Allow whose enrollment made `grant`, for the device `identity` when the helper names it. */
  directChoiceByGrant(grant: string, identity?: string): EngineDirectChoice | undefined {
    return directChoiceOf(
      identity === undefined
        ? this.db.database.prepare('SELECT * FROM net_engine_direct_choices WHERE grant=?').get(grant)
        : this.db.database
            .prepare('SELECT * FROM net_engine_direct_choices WHERE grant=? AND identity=?')
            .get(grant, identity)
    )
  }

  /** Every Allow kept for `invitation`. */
  directChoicesOf(invitation: string): EngineDirectChoice[] {
    return this.db.database
      .prepare('SELECT * FROM net_engine_direct_choices WHERE invitation=?')
      .all(invitation)
      .map(directChoiceOf)
      .filter((choice): choice is EngineDirectChoice => !!choice)
  }

  /** Keeps an Allow before it is sent. Throws when one is kept for that request already: the first answer stands. */
  addDirectChoice(choice: Omit<EngineDirectChoice, 'grant'>): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare('INSERT INTO net_engine_direct_choices(request,invitation,identity,name,access,grant) VALUES(?,?,?,?,?,NULL)')
        .run(
          choice.request,
          choice.invitation,
          choice.identity,
          choice.name,
          choice.access ? JSON.stringify(choice.access) : null
        )
    })
  }

  /** The helper enrolled this Allow's device under `grant` (provisional until its first stream). */
  setDirectChoiceGrant(request: string, grant: string): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database.prepare('UPDATE net_engine_direct_choices SET grant=? WHERE request=?').run(grant, request)
    })
  }

  /** Drops the Allow on `request`. */
  dropDirectChoice(request: string): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database.prepare('DELETE FROM net_engine_direct_choices WHERE request=?').run(request)
    })
  }

  /**
   * Drops the Allows whose request ended before an enrollment: those on `invitation`, or every one when it is
   * omitted (the helper that held the requests went away). An Allow whose device was enrolled stays for its commit.
   */
  dropUnenrolledDirectChoices(invitation?: string): void {
    this.db.transaction(() => {
      this.db.charge(1)
      if (invitation === undefined)
        this.db.database.prepare('DELETE FROM net_engine_direct_choices WHERE grant IS NULL').run()
      else
        this.db.database
          .prepare('DELETE FROM net_engine_direct_choices WHERE grant IS NULL AND invitation=?')
          .run(invitation)
    })
  }

  /**
   * This computer's key was replaced, in one transaction: nothing of the old key's may match what the new key's
   * helper does (its grant numbers start again from the first). Every serving row becomes `key_replaced`; a removal
   * under way finishes here, as the new helper holds nothing of it; a tombstone keeps its row. Each moves the old
   * grant numbers it held to `retired`. The Pair with IP answers and the levels reserved for invitations go with the
   * old helper's requests. Answers the ids retired or removed.
   */
  retireForNewKey(at: number): NodeId[] {
    const changed: NodeId[] = []
    const database = this.db.database
    this.db.transaction(() => {
      for (const row of this.all()) {
        if (row.state === 'key_replaced') continue
        const removing = row.state === 'removing'
        // The other computer let the old key in: nothing can be told over the new one.
        if (row.telling !== undefined) this.update(row.localId, { telling: null })
        if (!isServingState(row.state) && !removing && !row.grant && !row.revoking) continue
        this.db.charge(removing ? 16 : 1)
        const kept: EngineRetired = {
          reason: 'key_replaced',
          at,
          state: row.state,
          ...(row.grant ? { grant: row.grant } : {}),
          ...(row.revoking ? { revoking: row.revoking } : {})
        }
        if (removing) this.dropRows(row.localId)
        const state = isServingState(row.state) ? 'key_replaced' : 'removed'
        database
          .prepare(
            "UPDATE net_engine_peers SET state=?,grant='',revoking=NULL,ticket=NULL,arrival=NULL,confirmed=NULL,link=NULL,retired=? WHERE local_id=?"
          )
          .run(state, JSON.stringify(kept), row.localId)
        changed.push(row.localId)
      }
      this.db.charge(1)
      database.prepare('DELETE FROM net_engine_direct_choices').run()
      this.dropPendingAccess()
    })
    return changed
  }

  /**
   * Every pairing with the device of `row` that is not removed yet: the same network key, or a pairing with a key that
   * was lost whose computer proved to be the same one.
   */
  rowsOfDevice(row: Pick<EnginePeerRow, 'localId' | 'endpoint'>): EnginePeerRow[] {
    const computer = this.computerColumn(row.localId)
    return this.all().filter(
      (other) =>
        other.state !== 'removed' &&
        (other.localId === row.localId ||
          (!!row.endpoint && other.endpoint === row.endpoint) ||
          (!!computer && other.state === 'key_replaced' && this.computerColumn(other.localId) === computer))
    )
  }

  /**
   * Two rows of one device become one, in one write: `into` takes `change` (and `addresses`, and the computer the
   * others proved when it has none), and the others end, with what this profile kept for each. How that device's threads
   * are listed here goes on; the copies of the threads themselves are read again when one is opened, as after pairing.
   */
  absorb(
    others: readonly NodeId[],
    into: NodeId,
    change: EnginePeerChange,
    addresses?: string[]
  ): EnginePeerRow | undefined {
    this.db.transaction(() => {
      const proven = this.computerColumn(into) ?? others.map((node) => this.computerColumn(node)).find(Boolean)
      for (const other of others) {
        // Of the copies kept for both (its lists, a thread), the ones it sent last.
        this.db.database
          .prepare(
            'DELETE FROM remote_copies WHERE node=? AND EXISTS (SELECT 1 FROM remote_copies AS newer WHERE newer.node=? AND newer.subject=remote_copies.subject AND newer.saved_at>remote_copies.saved_at)'
          )
          .run(into, other)
        for (const table of ['remote_thread_order', 'remote_thread_opened', 'remote_copies']) {
          this.db.database.prepare(`UPDATE OR IGNORE ${table} SET node=? WHERE node=?`).run(into, other)
          this.db.database.prepare(`DELETE FROM ${table} WHERE node=?`).run(other)
        }
        this.prune(other)
      }
      if (proven) this.db.database.prepare('UPDATE net_engine_peers SET computer=? WHERE local_id=?').run(proven, into)
      this.update(into, change)
      if (addresses) this.setAddresses(into, addresses)
    })
    return this.get(into)
  }

  /**
   * Marks pairings as being removed, all in one write: from here none of them serves, and a start finishes each.
   * `ended`: the other side ended them, so they end as `ended`. `telling`: the pairings whose other computer is still
   * to hear of this removal.
   */
  markRemoving(localIds: readonly NodeId[], how: { ended?: EngineEnded; telling?: readonly NodeId[]; at?: number } = {}): void {
    this.db.transaction(() => {
      this.db.charge(1)
      const mark = this.db.database.prepare(
        "UPDATE net_engine_peers SET state='removing',not_accepted=NULL,in_unused=NULL,regrant=NULL,ended=?,telling=? WHERE local_id=? AND state NOT IN ('removed','replaced')"
      )
      for (const localId of localIds)
        mark.run(
          how.ended ? JSON.stringify(how.ended) : null,
          how.telling?.includes(localId) ? String(how.at ?? Date.now()) : null,
          localId
        )
    })
  }

  /**
   * The last step of a pairing the other side ended, in one transaction: what that device saved here goes;
   * its access and the row, as `ended`, stay for the next pairing with it.
   */
  endRow(localId: NodeId): void {
    this.db.transaction(() => {
      this.db.charge(16)
      this.dropRows(localId, true)
      this.db.database
        .prepare(
          "UPDATE net_engine_peers SET state='ended',grant='',revoking=NULL,forgetting=NULL,ticket=NULL,arrival=NULL,confirmed=NULL,link=NULL,approved=NULL,offered=NULL,share=NULL,ways_off=NULL,not_accepted=NULL,in_unused=NULL,ways=NULL,one_way=NULL,proof_refused=NULL,regrant=NULL,addresses=NULL,reach=NULL,typed=NULL,ssh=NULL,telling=NULL WHERE local_id=? AND state='removing'"
        )
        .run(localId)
    })
  }

  /** Every row in `state`, oldest first. */
  inState(state: EnginePeerState): EnginePeerRow[] {
    return this.all().filter((row) => row.state === state)
  }

  /**
   * Whether any row, whatever its state, is for the grant `grant` this computer issued, or is revoking it. `live`: only
   * a pairing that is not over. The account's grant outlives a pairing removed here, and may let that device in again.
   */
  holdsGrant(grant: string, identity?: string, live = false): boolean {
    if (live) return this.all().some((row) => row.endpoint === identity && row.state !== 'removed' && row.state !== 'ended' && (row.grant === grant || row.revoking === grant))
    if (identity !== undefined)
      return !!this.db.database.prepare('SELECT 1 FROM net_engine_peers WHERE endpoint=? AND (grant=? OR revoking=?) LIMIT 1')
        .get(identity, grant, grant)
    return !!this.db.database.prepare('SELECT 1 FROM net_engine_peers WHERE grant=? OR revoking=? LIMIT 1')
      .get(grant, grant)
  }

  /**
   * The last step of a removal (§5.4 step 3), in one transaction: the pairing's policy, its call aliases and its
   * artifacts go; the row stays as a `removed` tombstone.
   *
   * `keepAccess`: nobody removed that computer. Only what linked it here by itself is over (it or this computer left the
   * Mousse ID account, its binding there changed), so what its owner chose for it is kept for when it
   * is back. After a Remove, or once let in by an Allow, it starts from the default.
   */
  prune(localId: NodeId, keepAccess = false): void {
    this.db.transaction(() => {
      this.db.charge(16)
      // Moved to a fresh id in this transaction, kept for the device itself: back through the account it has what its
      // owner chose, a block too. A Remove of a blocked one keeps the block alone. A pairing a newer one took the place
      // of keeps nothing: that one has what it is to have.
      const pruned = this.get(localId)
      const row = pruned?.state === 'replaced' ? undefined : pruned
      // A computer's, or a hand-made pairing's the account's grant stands in for; else an account phone's.
      const phone = !!row && (row.accountGrant ? row.accountGrant === ACCOUNT_PHONE : row.source === 'account' && !row.computerBinding)
      const computer = !!row && !phone && !!(row.computerBinding || row.accountGrant)
      const key = !row ? undefined : computer ? computerReservation(row.endpoint) : phone ? accountReservation(row.endpoint) : undefined
      const kept = key && this.db.database.prepare('SELECT blocked FROM net_node_policy WHERE node=?').get(localId)
      const keepsAll = keepAccess && computer
      if (key && kept && (keepsAll || Number(kept.blocked) === 1)) {
        const lost = keepsAll ? this.lostAccess(localId) : undefined
        const pending = this.pendingAccess(key)
        this.db.charge(2)
        this.db.database.prepare('UPDATE net_engine_pending_access SET had_access=? WHERE invitation=?').run(lost ? JSON.stringify(lost) : null, key)
        this.db.database.prepare('DELETE FROM net_node_policy WHERE node=?').run(pending)
        this.db.database.prepare('UPDATE net_node_policy SET node=? WHERE node=?').run(pending, localId)
        this.db.afterCommit(() => this.policyMoved?.())
      }
      // What the owner chose in an Allow is newer than what was kept before: that is over with a refusal, and gives no
      // more than the default after a sign-out, which itself raises nothing (`dropAccountRow` narrows it by the Allow's).
      if (row && !keepAccess) this.forgetKeptLevel(row.endpoint)
      else if (row && phone) this.capKeptLevel(row.endpoint)
      this.dropRows(localId)
      this.db.database
        .prepare("UPDATE net_engine_peers SET state='removed',ticket=NULL,arrival=NULL,confirmed=NULL,link=NULL,leaving=NULL WHERE local_id=?")
        .run(localId)
    })
  }

  /**
   * The start-up sweep (§5.4 step 4): what late writes of aborted handlers left under a tombstoned id goes, then
   * the tombstone. It works only from tombstoned ids. Answers the ids swept.
   */
  sweep(): NodeId[] {
    const swept: NodeId[] = []
    for (const row of this.inState('removed').filter((gone) => gone.telling === undefined && !gone.forgetting))
      this.db.transaction(() => {
        this.db.charge(16)
        this.dropRows(row.localId)
        this.db.database.prepare('DELETE FROM net_engine_peers WHERE local_id=?').run(row.localId)
        swept.push(row.localId)
      })
    return swept
  }

  /**
   * The computer a row was proven by. Only `computers.ts` reads and writes the `computer` column, so
   * pairing ids and computer ids are joined in one place.
   */
  computerColumn(localId: NodeId): ComputerId | undefined {
    const row = this.db.database.prepare('SELECT computer FROM net_engine_peers WHERE local_id=?').get(localId)
    return typeof row?.computer === 'string' ? (row.computer as ComputerId) : undefined
  }

  /** Every row, in any state, a computer proved (`computers.ts` only): a removed or key-replaced one keeps its computer. */
  rowsOfComputer(
    computer: ComputerId
  ): Array<{ localId: NodeId; state: EnginePeerState; name: string; pairedAt: number; retiredAt?: number }> {
    return this.db.database
      .prepare('SELECT local_id,state,name,paired_at,retired FROM net_engine_peers WHERE computer=? ORDER BY paired_at,rowid')
      .all(computer)
      .map((row) => {
        const retired = readRetired(row.retired)
        return {
          localId: row.local_id as NodeId,
          state: row.state as EnginePeerState,
          name: String(row.name),
          pairedAt: Number(row.paired_at),
          ...(retired ? { retiredAt: retired.at } : {})
        }
      })
  }

  /** A computer's display name and when it was last proven here (`computers.ts` only). */
  knownComputer(computer: ComputerId): { name: string; lastSeen: number } | undefined {
    const row = this.db.database.prepare('SELECT name,last_seen FROM known_computers WHERE computer=?').get(computer)
    return row ? { name: String(row.name), lastSeen: Number(row.last_seen) } : undefined
  }

  /** Records a computer proven now, under `name` (an empty name keeps the one it had) (`computers.ts` only). */
  rememberComputer(computer: ComputerId, name: string, at: number): void {
    this.db.transaction(() => {
      this.db.charge(1)
      this.db.database
        .prepare(
          "INSERT INTO known_computers VALUES(?,?,?) ON CONFLICT(computer) DO UPDATE SET name=CASE WHEN excluded.name='' THEN known_computers.name ELSE excluded.name END,last_seen=excluded.last_seen"
        )
        .run(computer, name, Math.floor(at))
    })
  }

  /** The serving row proven by `computer` (`computers.ts` only). */
  servingByComputer(computer: ComputerId): NodeId | undefined {
    const row = this.db.database
      .prepare(`SELECT local_id FROM net_engine_peers WHERE computer=? AND state NOT IN (${NOT_SERVING})`)
      .get(computer)
    return row ? (row.local_id as NodeId) : undefined
  }

  /**
   * Pins a row's computer and fences any pairing it replaces in the same transaction.
   */
  computerTransaction<T>(
    work: (tx: {
      set(localId: NodeId, computer: ComputerId): void
      /** Fences a serving row (`replaced`) in the same write; false when it no longer serves. */
      fence(localId: NodeId): boolean
    }) => T
  ): T {
    const database = this.db.database
    return this.db.transaction(() => {
      this.db.charge(2)
      return work({
        set: (localId, computer) =>
          void database.prepare('UPDATE net_engine_peers SET computer=? WHERE local_id=?').run(computer, localId),
        fence: (localId) =>
          database
            .prepare(`UPDATE net_engine_peers SET state='replaced' WHERE local_id=? AND state NOT IN (${NOT_SERVING})`)
            .run(localId).changes === 1
      })
    })
  }

  /**
   * Deletes every row this profile keeps for the pairing `localId`, inside the caller's transaction. `stays`: its row
   * goes on, under a new grant or as `ended`, so what belongs to the device stays: its access, and when it was last seen.
   */
  private dropRows(localId: NodeId, stays = false): void {
    const database = this.db.database
    const has = (table: string): boolean =>
      !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    const streams = new Set<string>()
    if (!stays && has('net_node_policy'))
      database.prepare('DELETE FROM net_node_policy WHERE node=?').run(localId)
    // When it was last seen, and what it said of itself (its version, whether it updates itself).
    if (!stays && has(ENGINE_PRESENCE_TABLE))
      database.prepare(`DELETE FROM ${ENGINE_PRESENCE_TABLE} WHERE node=?`).run(localId)
    if (has('net_rpc_aliases'))
      database.prepare('DELETE FROM net_rpc_aliases WHERE caller=?').run(localId)
    if (has('net_bridge_artifacts')) {
      for (const row of database
        .prepare('SELECT stream FROM net_bridge_artifacts WHERE caller=?')
        .all(localId))
        streams.add(String(row.stream))
      database.prepare('DELETE FROM net_bridge_artifacts WHERE caller=?').run(localId)
    }
    if (has('net_bridge_artifact_uploads'))
      database.prepare('DELETE FROM net_bridge_artifact_uploads WHERE caller=?').run(localId)
    for (const stream of streams) dropStream(this.db, stream)
  }
}

/**
 * Deletes a stream and what is stored under it (its generations and records, event ids, blob references and
 * outbox), inside the caller's transaction. Blobs nothing references any more go with the next blob collection.
 */
function dropStream(db: NetDatabase, stream: string): void {
  const database = db.database
  database.prepare('DELETE FROM net_blob_refs WHERE stream=?').run(stream)
  database.prepare('DELETE FROM net_event_ids WHERE stream=?').run(stream)
  database.prepare('DELETE FROM net_outbox WHERE stream=?').run(stream)
  database
    .prepare(
      'DELETE FROM net_records WHERE generation IN (SELECT id FROM net_generations WHERE stream=?)'
    )
    .run(stream)
  database.prepare('DELETE FROM net_generations WHERE stream=?').run(stream)
  database.prepare('DELETE FROM net_streams WHERE id=?').run(stream)
}

function toRow(row: Record<string, unknown>): EnginePeerRow {
  const text = (value: unknown): string | undefined =>
    value === null || value === undefined ? undefined : String(value)
  const receipt = text(row.receipt),
    invitation = text(row.invitation),
    ticket = text(row.ticket),
    addresses = readAddresses(row.addresses),
    approved = readAddresses(row.approved),
    share = readAddresses(row.share),
    offered = readAddresses(row.offered),
    reach = readReach(parsed(row.reach)),
    typed = readAddresses(row.typed),
    ssh = readJournal(row.ssh),
    link = readLink(row.link),
    retired = readRetired(row.retired),
    waysOff = readWaysOff(row.ways_off),
    ended = readEnded(row.ended),
    proofRefused = readProofRefused(row.proof_refused)
  return {
    localId: row.local_id as NodeId,
    ownEnrollment: String(row.own_enrollment ?? ''),
    endpoint: String(row.endpoint),
    fingerprint: String(row.fingerprint),
    grant: String(row.grant),
    name: String(row.name),
    ...(row.device_kind === 'phone' ? { deviceKind: 'phone' as const } : {}),
    ...(row.bots_picked === 'true' ? { botsPicked: true as const } : {}),
    state: row.state as EnginePeerState,
    ...(receipt === undefined ? {} : { receipt }),
    pairedAt: Number(row.paired_at),
    ...(invitation === undefined ? {} : { invitation }),
    ...(ticket === undefined ? {} : { ticket }),
    ...(row.arrival === 'scan' || row.arrival === 'link' ? { arrival: row.arrival } : {}),
    ...(typeof row.confirmed === 'string' ? { confirmed: row.confirmed } : {}),
    ...(addresses.length ? { addresses } : {}),
    ...(typeof row.computer_binding === 'string' ? { computerBinding: row.computer_binding } : {}),
    ...(row.source === 'ssh' || row.source === 'account' ? { source: row.source } : {}),
    ...(approved.length ? { approved } : {}),
    ...(share.length ? { share } : {}),
    ...(offered.length ? { offered } : {}),
    ...(reach ? { reach } : {}),
    ...(typed?.length ? { typed } : {}),
    ...(ssh ? { ssh } : {}),
    ...(link ? { link } : {}),
    ...(row.ways === 'in' || row.ways === 'out' ? { ways: row.ways } : {}),
    ...(row.one_way === 'true' ? { oneWay: true } : {}),
    ...(typeof row.revoking === 'string' ? { revoking: row.revoking } : {}),
    ...(row.not_accepted === 'true' ? { notAccepted: true } : {}),
    ...(row.in_unused === 'true' ? { inUnused: true } : {}),
    ...(row.stopped_using === 'true' ? { stoppedUsing: true } : {}),
    ...(row.forgetting === 'true' ? { forgetting: true } : {}),
    ...(typeof row.account_grant === 'string' ? { accountGrant: row.account_grant } : {}),
    ...(row.account_only === 'true' ? { accountOnly: true } : {}),
    ...(row.leaving === 'asking' || row.leaving === 'left' ? { leaving: row.leaving } : {}),
    ...(waysOff ? { waysOff } : {}),
    ...(ended ? { ended } : {}),
    ...(typeof row.telling === 'string' ? { telling: Number(row.telling) } : {}),
    ...(row.regrant === 'true' ? { regrant: true } : {}),
    ...(typeof row.had_access === 'string' ? { hadAccess: JSON.parse(row.had_access) as AccessPresetFields } : {}),
    ...(retired ? { retired } : {}),
    ...(proofRefused ? { proofRefused } : {})
  }
}

function readEnded(value: unknown): EngineEnded | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const saved = JSON.parse(value) as Partial<EngineEnded>
    return {
      at: typeof saved.at === 'number' ? saved.at : 0,
      why: saved.why === 'signed_out_there' ? 'signed_out_there' : 'removed_there',
      ...(saved.dismissed === true ? { dismissed: true } : {})
    }
  } catch {
    // Unreadable, but the pairing did end.
    return { at: 0, why: 'removed_there' }
  }
}

function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function readProofRefused(value: unknown): ProofRefused | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const parsed = JSON.parse(value) as { reason?: unknown; at?: unknown; computer?: unknown }
    if (typeof parsed.reason !== 'string' || typeof parsed.at !== 'number') return undefined
    return { reason: parsed.reason, at: parsed.at, ...(isComputerId(parsed.computer) ? { computer: parsed.computer } : {}) }
  } catch {
    return undefined
  }
}

function readRetired(value: unknown): EngineRetired | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const retired = JSON.parse(value) as EngineRetired
    return retired?.reason === 'key_replaced' ? retired : undefined
  } catch {
    return undefined
  }
}

function readWaysOff(value: unknown): EngineWaysOff | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const saved = JSON.parse(value) as Record<string, Record<string, unknown>>
    const texts = (list: unknown): string[] =>
      Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
    const out: EngineWaysOff = {}
    for (const way of DEVICE_WAYS) {
      const off = saved?.[way]
      if (!off || typeof off !== 'object') continue
      const grant = grantWays(off.grant)
      const [addresses, approved, offered, relays] = [off.addresses, off.approved, off.offered, off.relays].map(texts)
      out[way] = {
        ...(grant ? { grant } : {}),
        ...(addresses!.length ? { addresses } : {}),
        ...(approved!.length ? { approved } : {}),
        ...(offered!.length ? { offered } : {}),
        ...(relays!.length ? { relays } : {}),
        ...(off.ssh === true ? { ssh: true as const } : {}),
        ...(off.pending === 'on' || off.pending === 'off' ? { pending: off.pending } : {})
      }
    }
    return Object.keys(out).length ? out : undefined
  } catch {
    return undefined
  }
}

function readLink(value: unknown): EngineLink | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const link = JSON.parse(value) as Partial<EngineLink>
    if (typeof link?.ticket !== 'string' || typeof link.ticketHash !== 'string') return undefined
    const strings = (list: unknown): string[] =>
      Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
    return {
      ticket: link.ticket,
      ticketHash: link.ticketHash,
      invitation: typeof link.invitation === 'string' ? link.invitation : '',
      approved: strings(link.approved),
      share: strings(link.share),
      ...(typeof link.expiresAt === 'number' ? { expiresAt: link.expiresAt } : {}),
      pending: link.pending === true,
      ...(link.oneWay === true ? { oneWay: true } : {})
    }
  } catch {
    return undefined
  }
}

function readJournal(value: unknown): EngineSshJournal | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const journal = JSON.parse(value) as EngineSshJournal
    return journal && typeof journal.requestId === 'string' ? journal : undefined
  } catch {
    return undefined
  }
}

function readAddresses(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const list: unknown = JSON.parse(value)
    return Array.isArray(list)
      ? list.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export { DeviceRegistry as EnginePeerStore }
