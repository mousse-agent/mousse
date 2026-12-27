/** Inputs are local projections of verified records, never JSON supplied by a peer or a model.
 * All person references other than memberId and Subject.person identify ONE stay in the Group.
 * IDs of bots and rights are never reassigned. Digests cover canonical bytes including files.
 */
export type Subject = 'everyone' | { role: string } | { person: string; stay: string }
export type Member = { memberId: string; stay: string; guest?: boolean; admin?: boolean }
export type Mention = {
  current: boolean
  asker: Member
  members: readonly string[]
  roleIds: readonly string[]
  to: readonly Subject[]
  botPresent: boolean
  paused: boolean
}

export type RoleMembership = { role: string; stay: string; joinId: string }
export type Right = {
  id: string
  version: number
  bot: string
  ability: string
  abilityVersion: number
  scope: readonly string[]
  to: readonly Subject[]
  /** The owner's agreement names this particular addition to the role. */
  agreed?: readonly RoleMembership[]
  groupOwner?: string
  alone?: boolean
}
export type Bot = {
  id: string
  owner?: string
  /** Omitted while the computer's operators are unknown. */
  operators?: readonly string[]
  paused: boolean
}
export type Ability = {
  bot: string
  id: string
  version: number
  kind: 'answer' | 'read' | 'act' | 'private_answers'
  /** Set by the local catalogue only for fixed, structured results. */
  passable?: boolean
  /** An action on a resource requiring its owner's additional consent. */
  confirmWith?: string
  external?: 'web' | 'send'
}
export type Place = {
  id: string
  kind: 'open' | 'channel' | 'private'
  version: number
  /** Explicit members, excluding automatic readers. */
  members: readonly string[]
  bots: readonly string[]
}
export type PolicyState = {
  /** Independently confirmed current rights, roles, memberships, devices and source metadata. */
  current: boolean
  group: string
  groupOwner: string
  members: readonly Member[]
  roles: readonly RoleMembership[]
  places: readonly Place[]
  bots: readonly Bot[]
  abilities: readonly Ability[]
  rights: readonly Right[]
  /** Current commitments to the applicable rights and source versions. */
  rightsVersion: string
  sourceVersion: string
  now: number
}

export type Origin = { right: string; ability: string; resource: string }
export type Item = {
  id: string
  group: string
  /** Conversation-bound history, files, notes and summaries. */
  place?: string
  readers: 'everyone' | readonly string[]
  from: readonly Origin[]
  /** Only set on unmodified, signed human messages. */
  wordsBy?: string
}

/** Only verified, unconsumed confirmations bound to this Group and slip.
 * Pass receivers are the target owner, operators and Group owner. For actions the
 * input digest commits to the exact content and external recipients; receivers is empty. */
export type Confirmation = {
  by: string
  request: string
  step: string
  do: 'act' | 'pass'
  bot: string
  ability: string
  resource: string
  input: string
  receivers: readonly string[]
  audienceVersion: number
  rightsVersion: string
  sourceVersion: string
  expires: number
}
/** Question is a commitment to the original message identity, asker, bytes and revision.
 * A Today repeat must carry that original question, never a replacement prompt. */
export type Approval = {
  group: string
  request: string
  by: string
  mode: 'once' | 'today'
  bot: string
  question: string
  content: string
  place: string
  readers: readonly string[]
  bots: readonly string[]
  rightsVersion: string
  sourceVersion: string
  issued: number
  expires: number
  /** Confirmed by the owner stream as unused (Once) or still active (Today).
   * Today expires at the fixed midnight set there. */
  active: boolean
}

type Use = { ability: string; resource: string; input: string; confirmed?: readonly Confirmation[] }
export type Next =
  | { do: 'read'; item: Item }
  | ({ do: 'use' | 'act' } & Use)
  | { do: 'draft'; question: string }
  | { do: 'memory'; owner: string; source: 'personal' | 'former_group' }
  | { do: 'send'; content: string; approval?: Approval }
  | ({ do: 'pass'; to: string } & Use)

export type Step = { id: string; previous: string } & (
  { kind: 'steer'; by: string } | ({ kind: 'pass'; to: string } & Use)
)
export type PolicyRequest = {
  /** The local verifier checks every signature (including Next proofs), signer,
   * predecessor commitment, schedule, operation binding and replay index for this exact
   * request. Never accept this flag from the sender. Publication must recheck atomically. */
  verified: boolean
  slip: { id: string; group: string; asker: string; bot: string; place: string; question: string }
  steps: readonly Step[]
  audienceVersion: number
  read: readonly Item[]
  session: 'group' | 'draft'
}
export type Decision =
  | { do: 'go'; place: string; readers: string[]; botIds: string[]; quote?: string }
  | { do: 'ask'; approver: string; what: 'answer' | 'action' | 'passing on' }
  | { do: 'hold' }
  | {
      do: 'refuse'
      code: 'refused' | 'other_reader_not_allowed' | 'steered_without_right' | 'readers_changed'
    }
