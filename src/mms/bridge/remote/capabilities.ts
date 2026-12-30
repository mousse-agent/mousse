import type { NodeCapability } from '../../../shared/net'

/** Pure-data deny-default exposure table. No provider, login, filesystem or local PTY ingress. */
export const BRIDGE_REMOTE_METHODS = {
  'projects.list': { capability: 'read', mutating: false },
  'threads.list': { capability: 'read', mutating: false },
  'threads.get': { capability: 'read', mutating: false },
  'threads.search': { capability: 'read', mutating: false },
  'thread.snapshot': { capability: 'read', mutating: false },
  // A page of older messages, and a page of a reply too large for one RPC reply. Neither is kept in the ledger:
  // a transcript never goes to net.db, and a retry reads again.
  'thread.messages': { capability: 'read', mutating: false },
  'reply.page': { capability: 'read', mutating: false },
  'threads.create': { capability: 'write', mutating: true },
  // Which of this machine's projects is the same Git repository; answers an id, never a path.
  'projects.match': { capability: 'read', mutating: false },
  // Registers an existing directory as a project on the receiving machine; it never creates one.
  'projects.open': { capability: 'write', mutating: true },
  // Moves a project of the receiving machine to another of its folders, held to the same rules as `projects.open`.
  'projects.setPath': { capability: 'write', mutating: true },
  'threads.rename': { capability: 'write', mutating: true },
  'threads.pin': { capability: 'write', mutating: true },
  'threads.archive': { capability: 'write', mutating: true },
  // The thread menu's Regenerate title, Archive after and Delete: the same handlers as a window here. Only an archived
  // thread is deleted, for good.
  'threads.regenerateTitle': { capability: 'write', mutating: true },
  'threads.setExpiry': { capability: 'write', mutating: true },
  'threads.setMute': { capability: 'write', mutating: true },
  'threads.setHide': { capability: 'write', mutating: true },
  'threads.delete': { capability: 'write', mutating: true },
  'orchestrator.send': { capability: 'chat', mutating: true },
  'orchestrator.steer': { capability: 'chat', mutating: true },
  'orchestrator.abort': { capability: 'chat', mutating: true },
  // Voice chat opened on the thread, or its last reply was just played: this computer makes the thread's agent ready and
  // keeps it for five minutes. It sends no message and calls no model, and each call counts, so none is kept in the ledger.
  'thread.prepare': { capability: 'chat', mutating: false },
  'orchestrator.isTurnActive': { capability: 'read', mutating: false },
  'orchestrator.contextUsage': { capability: 'read', mutating: false },
  'orchestrator.pendingQuestions': { capability: 'read', mutating: false },
  'orchestrator.answerQuestions': { capability: 'chat', mutating: true },
  'orchestrator.dismissQuestions': { capability: 'chat', mutating: true },
  // Composer: model/effort/mode/skill choices, image staging and the thread's message queue.
  'composer.options': { capability: 'read', mutating: false },
  'threads.setModel': { capability: 'chat', mutating: true },
  'attachments.stage': { capability: 'chat', mutating: true },
  'queue.list': { capability: 'read', mutating: false },
  // The quick actions a thread's side card shows here (the profile's for every project, then its project's), as the
  // routed row of the same name answers them; a reply too large for one RPC reply comes in pages (`reply.page`).
  'quickActions.list': { capability: 'read', mutating: false },
  'queue.enqueue': { capability: 'chat', mutating: true },
  'queue.remove': { capability: 'chat', mutating: true },
  'queue.reorder': { capability: 'chat', mutating: true },
  'queue.promoteToSteer': { capability: 'chat', mutating: true },
  // Disk usage totals by project, thread and kind: ids, names and byte counts only, never a path. Cached; a remote caller cannot force a rescan.
  'storage.usage': { capability: 'read', mutating: false },
  // Token and cost totals from the coding agents' logs on that computer: agents, models and numbers, never a path or log line.
  'usage.history': { capability: 'read', mutating: false },
  // The limits of each provider this computer's Usage page lists, with the account each belongs to as the provider
  // reports it (`deviceUsageLimits.ts`): shares left and resets, never a key, proxy, amount or path.
  'usage.limits': { capability: 'read', mutating: false },
  // What a link in a message shows of its video, reel or post, read from its site by this computer: a phone never asks
  // the site itself. Only links `previewLinkOf` takes are read.
  'links.preview': { capability: 'read', mutating: false },
  // A thread's secret requests (`secret_request`), answered by the device's person as at a window here. The ledger
  // matches a retry of `answer` without its value (`remoteLedgerMatch`), so net.db keeps no trace of it.
  'secrets.requests.list': { capability: 'read', mutating: false },
  'secrets.requests.answer': { capability: 'chat', mutating: true },
  'secrets.requests.decline': { capability: 'chat', mutating: true },
  'secrets.requests.useSaved': { capability: 'chat', mutating: true },
  // A key pasted into a thread's or a bot's composer on the device, kept here as at a window (`secrets.keepPasted`).
  // The ledger matches a retry without its value.
  'secrets.keepPasted': { capability: 'chat', mutating: true }
} as const satisfies Record<string, { capability: NodeCapability; mutating: boolean }>
export type BridgeRemoteMethod = keyof typeof BRIDGE_REMOTE_METHODS
/**
 * The methods a phone may call here, as `net.info` reports them, so a phone shows an action only to a computer
 * that has it. An older computer reports none.
 */
export function bridgeRemoteMethodNames(): BridgeRemoteMethod[] {
  return Object.keys(BRIDGE_REMOTE_METHODS) as BridgeRemoteMethod[]
}
export type BridgeOrdinaryMethod = Exclude<
  BridgeRemoteMethod,
  | 'orchestrator.send'
  | 'orchestrator.steer'
  | 'orchestrator.abort'
  | 'thread.snapshot'
  | 'thread.messages'
  | 'reply.page'
  | 'attachments.stage'
>

/** The keys of a call's params that hold a secret value: never part of what the request ledger matches a retry on. */
const REMOTE_SECRET_KEYS: Partial<Record<BridgeRemoteMethod, readonly string[]>> = { 'secrets.requests.answer': ['value'], 'secrets.keepPasted': ['value'] }
/** What the ledger matches a retry of `method` on, when its params hold a secret value; absent otherwise. */
export function remoteLedgerMatch(method: BridgeRemoteMethod): ((params: unknown) => unknown) | undefined {
  const secret = REMOTE_SECRET_KEYS[method]
  if (!secret) return undefined
  return (params) => (params && typeof params === 'object' && !Array.isArray(params) ? Object.fromEntries(Object.entries(params).filter(([key]) => !secret.includes(key))) : params)
}
