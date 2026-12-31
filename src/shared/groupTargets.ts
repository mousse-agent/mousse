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

/**
 * What `GroupTargets` tells after a change was kept. Told to this process alone: after a restart, `list` with `after`. It
 * holds the whole item, whoever may read it: what a bot is told of it comes from `read` or `list`.
 */
export type GroupItemChange = { version: number; item: GroupItem; before?: GroupItemState }

/** `after`: only what changed since that version. */
export type GroupItemQuery = { groupId: string; channelId?: string; botId?: string; after?: number }
/** `unread`: it may read other channels too, and could be given nothing of them now. */
export type GroupItemPage = { version: number; items: GroupItem[]; unread?: true }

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
/** This bot may not do it by itself. That bot, or the owner, decides, and nothing was changed. */
export type GroupItemAsk = { ask: string | 'owner' }

/**
 * What a call comes from: how the running turn began, taken from that turn and never from a model, and whether that still
 * holds. The bot that made the Group has its owner's say here (`GroupCreators`) in one that the owner's own words began
 * (`owner`), and in one that goes on, within its limits, with the result of work it gave in a chain they or their live
 * schedule began (`continued`). Left out, as when another bot only asks it something: it has not.
 *
 * `carries` is called right before anything of another channel is given, also that nothing is there. True: what is made of it
 * goes out only to the readers it was checked for. False or left out: the bot gets its own channel alone.
 */
export type GroupItemTurn = { begun?: { by: 'owner' | 'continued'; still(): boolean }; carries?(): boolean }

/**
 * For the other parts of a Group setup. `by` is the bot that asks, by its ID in the Group: each call reads again whether
 * it still has its place, so none of them may be given a bot that a model named. Throws `DomainRpcError`: `not_found` (also
 * for what `by` may not read), `access_denied`, `stale_revision`, `id_conflict`, `invalid_params`, `limit`, or one that
 * says it can't be told now (`unavailable`, `cannot_check`, `storage_unavailable`, `unprotected`).
 */
export interface GroupTargetsPort {
  read(by: string, at: { groupId: string; itemId: string }, turn?: GroupItemTurn): Promise<GroupItem>
  list(by: string, query: GroupItemQuery, turn?: GroupItemTurn): Promise<GroupItemPage>
  /** The ID alone: a bot may give work to one whose items it may not read. */
  create(by: string, item: GroupItemNew, turn?: GroupItemTurn): Promise<{ itemId: string } | GroupItemAsk>
  change(by: string, edit: GroupItemEdit, turn?: GroupItemTurn): Promise<{ item: GroupItem } | GroupItemAsk>
  /** Returns how to stop listening. */
  onChange(listener: (change: GroupItemChange) => void): () => void
}

export const MAX_GROUP_ITEM_TITLE = 200
export const MAX_GROUP_ITEM_NOTE = 1000
export const MAX_GROUP_ITEM_UNIT = 40
/** In one Group. What is done stays, so that a summary can still count it. */
export const MAX_GROUP_ITEMS = 2000

const line = (value: unknown, most: number): value is string =>
  typeof value === 'string' && !!value && value.length <= most && value.trim() === value && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value)
export const isGroupItemTitle = (value: unknown): value is string => line(value, MAX_GROUP_ITEM_TITLE)
export const isGroupItemUnit = (value: unknown): value is string => line(value, MAX_GROUP_ITEM_UNIT)
/** Empty clears it. */
export const isGroupItemNote = (value: unknown): value is string => value === '' || line(value, MAX_GROUP_ITEM_NOTE)
export const isGroupItemNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
/** A day that exists. */
export const isGroupItemDue = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const at = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value)
}

/** What a bot's turn in a Group uses for them, once its owner approved targets there. */
export const GROUP_TARGET_TOOLS = ['group_targets_read', 'group_targets_save'] as const
export type GroupTargetTool = (typeof GROUP_TARGET_TOOLS)[number]
