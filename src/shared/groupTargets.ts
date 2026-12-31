/**
 * Targets and tasks of one person's bots in a Group: a company target, the department targets under it and their project
 * tasks. They are kept on the owner's computer that runs the bots (`src/mms/groups/targets`). The Group's server and its
 * other members get none of it: they read only what a bot says of it in a channel. Types and rules only. Browser-safe.
 */
export const GROUP_ITEM_STATES = ['open', 'working', 'blocked', 'done', 'dropped'] as const
export type GroupItemState = (typeof GROUP_ITEM_STATES)[number]
/** How far something countable has come: `{ goal: 100, now: 12, unit: 'signups' }`. */
export type GroupItemMeasure = { goal: number; now: number; unit: string }
/** Whoever made or changed an item: a bot by its ID in the Group, or the owner through a card they approved. */
export type GroupItemActor = { botId: string } | 'owner'

export type GroupItem = {
  itemId: string
  groupId: string
  kind: 'target' | 'task'
  /** The bot that has to reach or do it, and the channel that bot answers in. */
  botId: string
  channelId: string
  title: string
  /** The item it serves. Left out for a reader who may not read that one, as if there were none. */
  parentId?: string
  /** `2027-03-31`. */
  due?: string
  measure?: GroupItemMeasure
  state: GroupItemState
  /** The latest word on it, by whoever works on it. */
  note?: string
  /** Grows by one with each change of this item. A change names the one it was made for. */
  revision: number
  /** The Group's `version` at its last change: what is above a version read earlier is what is new since. */
  changedAt: number
  madeBy: GroupItemActor
  changedBy: GroupItemActor
  /** Milliseconds. */
  createdAt: number
  updatedAt: number
}

/** Lets a bot read the items of another channel, and so tell them in its own. Only the owner's card makes one. */
export type GroupItemView = { botId: string; channelId: string }

/** What `GroupTargets` tells after a change was kept. Told to this process alone: after a restart, `list` with `after`. */
export type GroupItemChange = { version: number; item: GroupItem; before?: GroupItemState }

/** `after`: only what changed since that version. */
export type GroupItemQuery = { groupId: string; channelId?: string; botId?: string; after?: number }
export type GroupItemPage = { version: number; items: GroupItem[] }

/** `opId`: repeated after a lost answer, it makes one item. */
export type GroupItemNew = {
  opId: string
  groupId: string
  kind: GroupItem['kind']
  botId: string
  title: string
  parentId?: string
  due?: string
  measure?: GroupItemMeasure
}
/** Only what is named changes. `now` moves the measure an item has. */
export type GroupItemEdit = {
  opId: string
  groupId: string
  itemId: string
  expectedRevision: number
  state?: GroupItemState
  note?: string
  now?: number
  title?: string
  due?: string
}
/** `ask`: this bot may not do it by itself. That bot, or the owner, decides, and nothing was changed. */
export type GroupItemResult = { item: GroupItem } | { ask: string | 'owner' }

/**
 * For the other parts of a Group setup. `by` is the bot that asks, by its ID in the Group: each call reads again whether
 * it still has its place, so none of them may be given a bot that a model named. Throws `DomainRpcError`: `not_found` (also
 * for what `by` may not read), `access_denied`, `stale_revision`, `id_conflict`, `invalid_params`, `limit`, or one that
 * says it can't be told now (`unavailable`, `cannot_check`, `storage_unavailable`, `unprotected`).
 */
export interface GroupTargetsPort {
  read(by: string, at: { groupId: string; itemId: string }): Promise<GroupItem>
  list(by: string, query: GroupItemQuery): Promise<GroupItemPage>
  create(by: string, item: GroupItemNew): Promise<GroupItemResult>
  change(by: string, edit: GroupItemEdit): Promise<GroupItemResult>
  /** Returns how to stop listening. */
  onChange(listener: (change: GroupItemChange) => void): () => void
}
