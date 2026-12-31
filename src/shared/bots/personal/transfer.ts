import type { BotChatMessage, BotError, BotMessageKind, BotSummary } from './chat'
import type { BotDefinition, BotLane, BotManifest, BotModelPick } from './definition'
import type { BotAskMode, BotEscalationStatus, BotPermissionRequest } from './escalation'
import type { BotJobAsker, BotJobState } from './jobs'
import type { BotJournalKind, BotMemoryKind, BotMemoryStatus, BotMemoryWrittenIn } from './memory'
import type { BotQuestionAnswer, BotQuestionFollow, BotQuestionSpec, BotQuestionStatus } from './questions'
import type { BotCard } from './cards'
import type { BotWakeEvent, BotWakeFired } from './wakes'
import type { BotSandboxSetting } from './sandbox'
import type { JobSchedule, TellMe } from '../../types'

/** Format version of a personal-bot transfer bundle. */
export const BOT_TRANSFER_FORMAT = 1
export const BOT_TRANSFER_FORMAT_WITH_ASKS = 2
/**
 * Format 3 carries the owner's command sandbox setting (`sandbox`, docs/plans/bot-sandbox-setting.md). Every bundle is
 * written in it, so an older Mousse refuses the move at its commit (`transfer_unsupported`) and the bot stays where it
 * is, rather than arriving there without its setting.
 */
export const BOT_TRANSFER_FORMAT_WITH_SANDBOX = 3

/**
 * One chunk of a transfer bundle or file crossing Mousse Net: 32 KiB. A chunk is staged on the target as base64 inside
 * a routed request, which may carry at most 48 KiB (`ROUTED_INLINE_MAX_BYTES`): 32 KiB is 43,692 bytes of base64,
 * leaving room for the longest file path and the other params.
 */
export const BOT_TRANSFER_CHUNK_BYTES = 32 * 1024

/** Maximum size of the serialized JSON transfer bundle (32 MiB). */
export const BOT_TRANSFER_MAX_BUNDLE_BYTES = 32 * 1024 * 1024

/**
 * Chunks of a move on their way at once. Each takes one of a connection's 16 places for bots, so most stay free for the
 * chats. The target takes a chunk of a file this far ahead of what it holds in order.
 */
export const BOT_TRANSFER_PARTS_IN_FLIGHT = 4

/** Maximum number of files in the bot's files folder transferred at once. */
export const BOT_TRANSFER_MAX_FILES = 2_000

/** How long a prepared export or staged import stays held before expiring automatically (10 minutes). */
export const BOT_TRANSFER_TTL_MS = 10 * 60_000

/**
 * How long a computer may take to get a bot ready to move, or to take it in once everything has arrived: both read
 * every file whole for its SHA-256, which for many gigabytes takes minutes.
 */
export const BOT_TRANSFER_STEP_DEADLINE_MS = 60 * 60_000

const TRANSFER_ID = /^trf_[A-Za-z0-9_-]{8,96}$/

/** Whether `value` is a valid transfer id (`trf_…`). */
export function isBotTransferId(value: unknown): value is string {
  return typeof value === 'string' && TRANSFER_ID.test(value)
}

/**
 * Validates a relative POSIX path inside the bot's files folder for transfer: no leading slash, no `..` traversal,
 * no NUL or backslashes, bounded length.
 */
export function isBotTransferFilePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 512) return false
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('\0')) return false
  const parts = value.split('/')
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..')
}

export interface BotTransferFileEntry {
  /** Relative POSIX path inside `<profile>/bots/files/<botId>/`. */
  path: string
  size: number
  sha256: string
}

export interface BotTransferGrantRow {
  digest: string
  manifest: BotManifest
  approvedAt: string
  revokedAt: string | null
}

export interface BotTransferAttachment {
  name: string
  /** Relative POSIX path inside the bot's files folder when transferred, or empty string. */
  relPath?: string
  card?: true
  applet?: BotChatMessage['applets'] extends Array<infer T> | undefined ? T : never
}

export interface BotTransferMessageRow {
  seq: number
  id: string
  at: string
  author: 'owner' | 'bot'
  kind: BotMessageKind
  text: string
  chipsJson: string
  askId: string | null
  error: BotError | null
  activationId: string | null
  attachments: BotTransferAttachment[] | null
  clientRequestId: string | null
  replyTo: string | null
  ownerReaction: string | null
  ownerReactionAt: string | null
  questionId: string | null
  cards: BotCard[] | null
  tell: 'now' | 'soon' | 'later' | null
  tellAt: string | null
  toldAt: string | null
  /** The bot asks something of its own accord that its owner has not been to yet (`bot_messages.waiting`). */
  waiting: boolean
}

export interface BotTransferJournalRow {
  seq: number
  at: string
  kind: BotJournalKind
  lane: BotLane | null
  activationId: string | null
  threadId: string | null
  sourceKey: string
  who: 'owner' | 'bot' | 'tool' | 'mousse'
  external: number
  text: string
  keys: string
  json: string | null
  redactedAt: string | null
}

export interface BotTransferMemoryRow {
  id: string
  version: number
  kind: BotMemoryKind
  text: string | null
  /** The password, key or code kept with it. */
  secret?: string
  textHash: string
  learnedAt: string
  validFrom: string | null
  expiresAt: string | null
  writtenIn: BotMemoryWrittenIn
  sourceSeq: number | null
  status: BotMemoryStatus
  reason: string | null
}

export interface BotTransferMemoryStateRow {
  key: string
  value: string
}

export interface BotTransferScheduleRow {
  scheduleId: string
  name: string
  prompt: string
  schedule: JobSchedule
  enabled: boolean
  paused: boolean
  /** A pause with an end: the scheduler resumes it then. */
  resumeAt?: string
  pausedReason?: string
  expiresAt?: string
  tellMe: TellMe
  createdBy: 'owner' | 'bot'
  createdAt: string
  model?: string
  pick?: BotModelPick
  say?: string
  ownerBegan?: true
}

export interface BotTransferReminderRow {
  ownerAsks?: string[]
  id: string
  dueAt: string
  text: string
  workTitle: string | null
  workBrief: string | null
  replyTo: string | null
  createdAt: string
  status: 'waiting' | 'delivered' | 'cancelled'
  deliveredAt: string | null
  messageId: string | null
  activationId: string | null
  wake: number
  event: BotWakeEvent | null
  fired: BotWakeFired | null
  chain: number
  snoozedFrom: string | null
  ownerSet: 0 | 1 | null
  ownerBegan: 0 | 1
  webhookRooted: 0 | 1
  workId: string | null
}

export interface BotTransferQuestionRow {
  id: string
  activationId: string
  dispatchN: number
  lane: BotLane
  spec: BotQuestionSpec
  follow: BotQuestionFollow
  status: BotQuestionStatus
  answer: BotQuestionAnswer | null
  answerMessage: string | null
  answeredAt: string | null
  readAt: string | null
  nextAt: string | null
  nudges: number
  messageId: string | null
  createdAt: string
}

export interface BotTransferEscalationRow {
  id: string
  activationId: string
  dispatchN: number
  toolCallId: string | null
  kind: 'escalate' | 'gate' | 'budget'
  permission: BotPermissionRequest
  reason: string
  status: BotEscalationStatus
  amount: number | null
  createdAt: string
  expiresAt: string | null
  answeredAt: string | null
  appliedAt: string | null
  mode: BotAskMode
  fingerprint: string
  title: string | null
  note: string | null
  messageId: string | null
  cooldownUntil: string | null
}

export interface BotTransferActionRow {
  id: string
  callKey: string
  activationId: string
  lane: BotLane
  kind: 'mcp' | 'secret_fetch'
  targetJson: string
  argsJson: string
  argsDigest: string
  bindingJson: string
  placeJson: string | null
  cardJson: string | null
  botNote: string | null
  status: 'open' | 'approved' | 'declined' | 'expired' | 'withdrawn' | 'running' | 'done' | 'failed' | 'uncertain'
  resultJson: string | null
  messageId: string | null
  nextAt: string | null
  nudges: number
  expiresAt: string | null
  answeredAt: string | null
  answeredDevice: string | null
  createdAt: string
  ranAt: string | null
}

export interface BotTransferJobRow {
  ownerAsk?: string
  id: string
  activationId: string
  threadId: string
  title: string
  project: string | null
  request: string
  askedBy: BotJobAsker
  state: BotJobState
  line: string | null
  notices: number
  createdAt: string
  updatedAt: string
  endedAt: string | null
}

export interface BotTransferOwnerAskRow {
  ask: string
  messageId: string
  ordinal: number
  activationId: string
  item: string
  createdAt: string
}

export interface BotTransferOwnerLaunchRow {
  ask: string
  attempt: number
  activationId: string
  callerThreadId: string
  kind: 'thread' | 'remote' | 'work' | 'send'
  key: string
  destination: string
  state: 'launched' | 'refused' | 'failed' | 'transferred'
  threadId: string | null
  runId: string | null
  workId: string | null
  workEnded: boolean
  createdAt: string
  updatedAt: string
  /**
   * A continuation of the ask on its thread (`OwnerAskOperation`), or its handoff to another bot, not a launch: kept so
   * the destination still tells the ask's launch from what followed it. Such a row is sent `transferred` whatever its
   * state: an older build, which reads every row as a launch, then refuses a new attempt of the ask there. An older build
   * leaves this field out.
   */
  operation?: 'continue' | 'recover' | 'handoff'
  /**
   * A continuation or recovery whose outcome is known (`launched`, `refused`, `failed`): that state, for a build that
   * reads `operation`, while `state` says `transferred` to one that does not. Absent while it is unconfirmed, and for a
   * handoff, which always arrives `transferred`.
   */
  operationState?: 'launched' | 'refused' | 'failed'
}

export interface BotTransferTurnUsageRow {
  activationId: string
  dispatchN: number
  lane: BotLane
  startedBy: string
  instanceId: string | null
  model: string | null
  contextGen: string
  freshContext: number
  startedAt: number
  gapMs: number | null
  systemChars: number
  preambleChars: number
  promptChars: number
  tools: number | null
  toolsChars: number | null
  reports: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  lastPrompt: number | null
  contextWindow: number | null
  cacheTtlMs: number | null
  lastRequestAt: number | null
  compactions: number
  quotaJson: string | null
}

/** Complete portable snapshot of a personal bot exported from one computer and imported onto another. */
export interface BotTransferBundle {
  format: typeof BOT_TRANSFER_FORMAT | typeof BOT_TRANSFER_FORMAT_WITH_ASKS | typeof BOT_TRANSFER_FORMAT_WITH_SANDBOX
  transferId: string
  botId: string
  exportedAt: string
  definition: BotDefinition
  draft?: BotDefinition
  registry: {
    createdAt: string
    pausedReason: 'owner' | null
    readSeq: number
  }
  grants: BotTransferGrantRow[]
  messages: BotTransferMessageRow[]
  journal: BotTransferJournalRow[]
  memories: BotTransferMemoryRow[]
  memoryState: BotTransferMemoryStateRow[]
  schedules: BotTransferScheduleRow[]
  /** The accounts it was limited to, by extension id: it is limited to the same ones where it arrives. */
  extensionAccounts?: Record<string, string[]>
  reminders: BotTransferReminderRow[]
  questions: BotTransferQuestionRow[]
  escalations: BotTransferEscalationRow[]
  actions: BotTransferActionRow[]
  jobs: BotTransferJobRow[]
  ownerAsks?: BotTransferOwnerAskRow[]
  ownerLaunches?: BotTransferOwnerLaunchRow[]
  turnUsage: BotTransferTurnUsageRow[]
  files: BotTransferFileEntry[]
  /**
   * The owner's command sandbox setting (format 3). Its revision starts again at 1 on the destination. `servers`: only
   * when the bot may ask to open one; an older destination, which doesn't read it, keeps servers inside the sandbox.
   */
  sandbox?: Pick<BotSandboxSetting, 'sandbox' | 'network' | 'servers'>
}

/** One chunk of a move as the target takes it (`importStage`). */
export interface BotTransferPart {
  kind: 'bundle' | 'file'
  /** The file's place in the bot's files folder; none for the bundle. */
  path?: string
  /** Of the whole bundle or file. */
  size: number
  offset: number
  dataB64: string
  /** With the bundle: the bytes of all the files that follow, so the target knows at once whether it has room. */
  filesBytes?: number
}

/** Result of preparing a bot for export on the source computer. */
export interface BotTransferPrepared {
  transferId: string
  botId: string
  bundleSize: number
  bundleSha256: string
  files: BotTransferFileEntry[]
  /** It is private here, and stays so on the computer it moves to. */
  private?: true
}

/** Every chunk of a move, in order: the bundle's, then each file's. An empty file is one empty chunk. */
export function* botTransferParts({ bundleSize, files }: Pick<BotTransferPrepared, 'bundleSize' | 'files'>): Generator<Omit<BotTransferPart, 'dataB64'>, undefined> {
  const filesBytes = files.reduce((sum, file) => sum + file.size, 0)
  const whole = [{ kind: 'bundle' as const, size: bundleSize, filesBytes }, ...files.map(({ path, size }) => ({ kind: 'file' as const, path, size }))]
  for (const one of whole) {
    for (let offset = 0; offset === 0 || offset < one.size; offset += BOT_TRANSFER_CHUNK_BYTES) yield { ...one, offset }
  }
}

/** One chunk read from a prepared export (either the JSON bundle or a file in the bot's files folder). */
export interface BotTransferReadChunk {
  dataB64: string
  offset: number
  total: number
  done: boolean
}

/** Result of finalizing (committing retirement or rolling back) a transfer on the source computer. */
export interface BotTransferFinalizeResult {
  retired: boolean
}

/** Result of staging, committing, or aborting a transfer import on the target computer. */
export type BotTransferImportResult =
  | { staged: true; received: number }
  | { imported: true; bot: BotSummary; modelsNeedPick?: boolean }
  | { aborted: true }

/** Result returned to the window by `bots.transfer`. */
export interface BotTransferResult {
  /** The bot on its new computer (qualified `<targetNode>:<botId>` when remote, plain `<botId>` when local). */
  bot: BotSummary
  /** The bot's previous ref before the move. */
  previousBotId: string
  /** Destination computer id (`'this_computer'` or `<targetNode>`). */
  targetNode: string
  /** True when one or more model picks are unavailable on the destination computer. */
  modelsNeedPick?: boolean
  /** Non-fatal warnings (for example if source cleanup needs attention). */
  warnings?: string[]
}
