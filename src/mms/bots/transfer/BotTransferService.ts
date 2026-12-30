import { createHash } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { withoutSettingsUndo, type BotCard } from '../../../shared/bots/personal/cards'
import { offerCardFor } from '../../../shared/bots/personal/offers'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import {
  BOT_MODEL_SLOT_KEYS,
  type BotDefinition,
  type BotManifest,
  type BotModelPick,
  type BotModelSlots
} from '../../../shared/bots/personal/definition'
import { BOT_SANDBOX_DEFAULT, isBotSandboxNetwork } from '../../../shared/bots/personal/sandbox'
import { canonicalManifest, manifestProblem } from '../../../shared/bots/personal/manifest'
import { EXTENSION_ID_PATTERN } from '../../../shared/extensions/manifest'
import type { BotModelOption } from '../../../shared/bots/personal/methods'
import { copyPick, isPinned } from '../../../shared/bots/personal/modelSlots'
import {
  BOT_TRANSFER_CHUNK_BYTES,
  BOT_TRANSFER_FORMAT,
  BOT_TRANSFER_FORMAT_WITH_ASKS,
  BOT_TRANSFER_FORMAT_WITH_SANDBOX,
  BOT_TRANSFER_MAX_BUNDLE_BYTES,
  BOT_TRANSFER_MAX_FILES,
  BOT_TRANSFER_PARTS_IN_FLIGHT,
  BOT_TRANSFER_TTL_MS,
  isBotTransferFilePath,
  isBotTransferId,
  type BotTransferAttachment,
  type BotTransferBundle,
  type BotTransferFileEntry,
  type BotTransferFinalizeResult,
  type BotTransferGrantRow,
  type BotTransferImportResult,
  type BotTransferPart,
  type BotTransferPrepared,
  type BotTransferReadChunk,
  type BotTransferScheduleRow
} from '../../../shared/bots/personal/transfer'
import { ROUTED_STAGE_DISK_RESERVE_BYTES } from '../../../shared/bridge/routed'
import { stageNoRoomText } from '../../../shared/net/errors'
import { diskFree } from '../chat/attachments'
import type { BotImageOption } from '../images/BotImageMaker'
import { BotDefinitionError, definitionProblem, isBotId, type BotDefinitionStore } from '../definitions/BotDefinitionStore'
import type { Starter } from '../../../shared/access'
import type { BotPrivacyStore } from '../definitions/BotSwitchStore'
import { GROUP_WORDS_PREFIX, JOB_BINDING_KEY, NOT_OF_GROUP, type BotPauseReason, type BotStore } from '../store/BotStore'
import { BOT_USAGE_WINDOW_MS } from '../activation/turnUsage'
import { ownerAskOperationOf } from '../ownerAsks'
import { CHAT_DIGEST_KEY } from '../memory/chatSummary'
import { endSessionsInTx, SESSION_GENERATION_KEY, WAITING_FILES_KEY, WORKER_SESSION_KEY } from '../memory/sessionGeneration'

/** Transient memory state keys tied to source threads, runtime processes, or in-flight activations. */
function isTransientMemoryStateKey(key: string): boolean {
  return (
    key.startsWith('cursor:') ||
    // Asked in a chat Group, which this computer answers.
    key.startsWith('group-question:') ||
    key.startsWith(GROUP_WORDS_PREFIX) ||
    key.startsWith('pack:') ||
    key.startsWith(JOB_BINDING_KEY) ||
    key.startsWith('draft:') ||
    key.startsWith(WAITING_FILES_KEY) ||
    key === 'promise_checks' ||
    key.startsWith('reply_copy:') ||
    key.startsWith('progress_pending:') ||
    key.startsWith('wish_over_cap_carried:') ||
    key.startsWith('reactions_carried:') ||
    key.startsWith('changelog_carried:') ||
    key.startsWith('transfer:') ||
    key.startsWith('watch-request:') ||
    // Conversations stay on the computer that held them; an imported bot begins its own (`endSessionsInTx`).
    key.startsWith(WORKER_SESSION_KEY) ||
    key === SESSION_GENERATION_KEY ||
    key === 'chat_epoch' ||
    key === 'chat_epoch:notices' ||
    key === 'chat_digest_pending'
  )
}

export class BotTransferError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'BotTransferError'
  }
}

export interface BotTransferHost {
  profileHome: string
  store: BotStore
  definitions: BotDefinitionStore
  privacy?: Pick<BotPrivacyStore, 'every' | 'set' | 'dropBots'>
  filesFolder(botId: string): string
  definitionOf(botId: string): BotDefinition
  summaryOf(botId: string): BotSummary
  ensureHome(botId: string, name: string): string
  quiesceForTransfer(botId: string, by: Starter): Promise<{ priorPausedReason: BotPauseReason | null; priorPausedUntil: string | null }>
  restoreAfterTransferAbort(botId: string, prior: { priorPausedReason: BotPauseReason | null; priorPausedUntil: string | null }): void
  retireAfterTransfer(botId: string, by: Starter): Promise<void>
  purgeTombstoneForImport(botId: string): Promise<void>
  /** Removes a bot whose import committed in `bots.db` but whose setup after it failed: rows, schedules, definition, files. */
  discardImport(botId: string): Promise<void>
  notifyBotImported(botId: string): void
  exportSchedules(botId: string): BotTransferScheduleRow[]
  importSchedules(botId: string, schedules: readonly BotTransferScheduleRow[]): void
  /** The accounts the bot is limited to, by extension id (`ExtensionStateStore.readAccess`). */
  extensionAccounts?: {
    read(botId: string): Promise<Record<string, string[]>>
    write(botId: string, accounts: Readonly<Record<string, string[]>>): Promise<void>
  }
  modelOptions?(): Promise<BotModelOption[]>
  imageOptions?(): Promise<BotImageOption[]>
  now(): number
}

interface PreparedExport {
  transferId: string
  botId: string
  bundleBytes: Buffer
  bundleSha256: string
  files: BotTransferFileEntry[]
  filesByPath: Map<string, { fullPath: string; size: number }>
  priorPause: { priorPausedReason: BotPauseReason | null; priorPausedUntil: string | null }
  /** When the target last read from it; it expires `BOT_TRANSFER_TTL_MS` after that, not after it began. */
  touchedAt: number
}

/** The bundle or one file as it arrives: the first `received` bytes are held, and the chunks at `ahead` came before their turn. */
interface StagedFile {
  fullPath: string
  size: number
  received: number
  ahead: Set<number>
}

interface StagedImport {
  transferId: string
  dir: string
  files: Map<string, StagedFile>
  bundle: StagedFile
  /** Of the bytes the files were said to take, those no file has claimed yet. */
  unclaimed: number
  /** Bytes of the bundle and the files still to come: room other moves must leave on the disk. */
  toCome: number
  /** When a chunk last arrived; it expires `BOT_TRANSFER_TTL_MS` after that. */
  touchedAt: number
}

function sha256OfBuffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** A piece at a time off the service's own turn: a bot may keep a film. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function toRelativePosix(rootReal: string, filePath: string): string | undefined {
  if (!filePath) return undefined
  try {
    const target = existsSync(filePath) ? realpathSync(filePath) : resolve(filePath)
    if (target !== rootReal && !target.startsWith(rootReal + sep)) return undefined
    const rel = relative(rootReal, target).split(sep).join(posix.sep)
    return isBotTransferFilePath(rel) ? rel : undefined
  } catch {
    return undefined
  }
}

interface BotFiles {
  entries: BotTransferFileEntry[]
  byPath: Map<string, { fullPath: string; size: number }>
}

async function walkBotFiles(folder: string): Promise<BotFiles> {
  const entries: BotTransferFileEntry[] = []
  const byPath = new Map<string, { fullPath: string; size: number }>()
  if (!existsSync(folder)) return { entries, byPath }
  // The folder itself is never followed either: a link there would move files from outside it.
  if (lstatSync(folder).isSymbolicLink()) {
    throw new BotTransferError('transfer_invalid', 'This bot’s files folder is a link to another folder, so it can’t be moved.')
  }
  const rootReal = realpathSync(folder)
  const visit = (dir: string, prefix: string): void => {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      const fullPath = join(dir, dirent.name)
      const stat = lstatSync(fullPath)
      // Never follow symlinks when exporting a bot's files folder.
      if (stat.isSymbolicLink()) continue
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name
      if (stat.isDirectory()) {
        visit(fullPath, rel)
        continue
      }
      if (!stat.isFile()) continue
      // Refused, never skipped: the source's files folder is deleted once the move finishes.
      if (!isBotTransferFilePath(rel)) {
        throw new BotTransferError('transfer_invalid', `${dirent.name.slice(0, 120)} has a name or path that can’t be moved. Rename it and try again.`)
      }
      if (byPath.size >= BOT_TRANSFER_MAX_FILES) {
        throw new BotTransferError('transfer_too_large', `This bot has more than ${BOT_TRANSFER_MAX_FILES} files to move.`)
      }
      const real = realpathSync(fullPath)
      if (!real.startsWith(rootReal + sep)) continue
      byPath.set(rel, { fullPath: real, size: stat.size })
    }
  }
  visit(rootReal, '')
  for (const [path, { fullPath, size }] of byPath) entries.push({ path, size, sha256: await sha256OfFile(fullPath) })
  return { entries, byPath }
}

function remapSeq(oldSeq: number, seqMap: Map<number, number>, sortedOld: number[]): number {
  const exact = seqMap.get(oldSeq)
  if (exact !== undefined) return exact
  // Find first mapped seq >= oldSeq (for window_start_seq) or last <= oldSeq.
  for (const candidate of sortedOld) {
    if (candidate >= oldSeq) return seqMap.get(candidate)!
  }
  const last = sortedOld.at(-1)
  return last !== undefined ? seqMap.get(last)! : 0
}

function remapThroughSeq(oldSeq: number, seqMap: Map<number, number>, sortedOld: number[]): number {
  const exact = seqMap.get(oldSeq)
  if (exact !== undefined) return exact
  let best = 0
  for (const candidate of sortedOld) {
    if (candidate <= oldSeq) best = seqMap.get(candidate)!
    else break
  }
  return best
}

/** A claim an ask recorded (`itemEvidence.ts`), the only journal rows whose JSON names other rows that are acted on. */
function isEvidenceRow(row: BotTransferBundle['journal'][number]): boolean {
  return row.kind === 'notice' && row.sourceKey.startsWith('evidence:')
}

/**
 * A claim's JSON with the numbers its rows got here. Every row it names comes before it, so `seqMap` has them all. A
 * source that did not come along becomes a negative number: it names no row, now or later, and two lost sources stay two.
 */
function remapEvidenceJson(raw: string | null, seqMap: ReadonlyMap<number, number>): string | null {
  if (raw === null) return null
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const exact = (value: unknown) => typeof value === 'number' ? seqMap.get(value) : undefined
  return JSON.stringify({
    ...data,
    source: exact(data.source) ?? (typeof data.source === 'number' ? -Math.abs(data.source) : undefined),
    itemSource: exact(data.itemSource),
    supersedes: exact(data.supersedes)
  })
}

/** The key of a finding's review (`review:<finding>:<item>`, `itemReviews.ts`) here; undefined when its finding is not. */
function remapReviewKey(key: string, findings: ReadonlyMap<number, number>): string | undefined {
  const [, seq, item] = /^review:(\d+):(i\d+)$/.exec(key) ?? []
  const mapped = seq === undefined ? undefined : findings.get(Number(seq))
  return mapped === undefined ? undefined : `review:${mapped}:${item}`
}

/** The rows a digest did not read whole (`j12, j15–j20`), by their numbers here; one that is gone has nothing left to read. */
function remapUnread(unread: string, seqMap: Map<number, number>, sortedOld: number[]): string | undefined {
  return unread.split(', ').flatMap((part) => {
    const [, from, through] = /^j(\d+)(?:–j(\d+))?$/.exec(part) ?? []
    if (from === undefined) return []
    if (through === undefined) return seqMap.has(Number(from)) ? [`j${seqMap.get(Number(from))}`] : []
    const [first, last] = [remapSeq(Number(from), seqMap, sortedOld), remapThroughSeq(Number(through), seqMap, sortedOld)]
    return first <= last ? [`j${first}–j${last}`] : []
  }).join(', ') || undefined
}

/** A digest's words with the rows it cites (`(j12, j15)`) and its range by their numbers here: a forget reads them. */
function remapCitations(text: string, seqMap: ReadonlyMap<number, number>): string {
  // Only those: a file may be called j12.pdf.
  return text.replace(/^My digest of the chat, .*|\((?:[ij]\d+(?:\s*(?:,|;|–|-|and)\s*)?)+(?:not read whole: [^)]*)?\)/g, (refs) =>
    refs.replace(/\bj(\d+)\b/g, (_ref, seq: string) => `j${seqMap.get(Number(seq)) ?? 0}`))
}

/** What a digest's row in the journal says it read, by the numbers here. */
function remapDigestJson(raw: string | null, seqMap: Map<number, number>, sortedOld: number[]): string | null {
  const range = JSON.parse(raw ?? '{}') as { fromSeq?: number; throughSeq?: number }
  if (range.fromSeq === undefined || range.throughSeq === undefined) return raw
  return JSON.stringify({ ...range, fromSeq: remapSeq(range.fromSeq, seqMap, sortedOld), throughSeq: remapThroughSeq(range.throughSeq, seqMap, sortedOld) })
}

function remapMemoryStateValue(key: string, rawValue: string, seqMap: Map<number, number>, sortedOld: number[]): string {
  // How far the bot's replies were read for promises (`trackReplyPromises`): a row number of the old journal, so a mark
  // kept as it was would skip the new computer's replies, or read old ones again.
  if (key === 'promises_read') {
    const parsed = Number(rawValue)
    return JSON.stringify(!sortedOld.length || !(parsed > 0) ? 0 : remapThroughSeq(parsed, seqMap, sortedOld))
  }
  if (!sortedOld.length && !key.startsWith('item:')) return rawValue
  try {
    const parsed = JSON.parse(rawValue) as unknown
    if (key === 'window_start_seq' && typeof parsed === 'number') {
      return JSON.stringify(parsed <= 0 ? 0 : remapSeq(parsed, seqMap, sortedOld))
    }
    if (key === 'standing_wish_cursor' && typeof parsed === 'number') {
      return JSON.stringify(parsed <= 0 ? 0 : remapThroughSeq(parsed, seqMap, sortedOld))
    }
    if (key === 'chat_summary' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const summary = parsed as Record<string, unknown>
      const out: Record<string, unknown> = { ...summary }
      if (typeof summary.throughSeq === 'number') out.throughSeq = remapThroughSeq(summary.throughSeq, seqMap, sortedOld)
      if (Array.isArray(summary.sources)) {
        // 0: a line whose row is not known, so a forget folds the summary again.
        out.sources = summary.sources.map((s) => (typeof s === 'number' && s > 0 ? seqMap.get(s) ?? 0 : s))
      }
      if (Array.isArray(summary.digests)) {
        if (typeof summary.text === 'string') out.text = remapCitations(summary.text, seqMap)
        out.digests = summary.digests.map((d) => {
          if (!d || typeof d !== 'object') return d
          const digest = d as Record<string, unknown>
          return {
            ...digest,
            ...(typeof digest.text === 'string' ? { text: remapCitations(digest.text, seqMap) } : {}),
            ...(typeof digest.fromSeq === 'number' ? { fromSeq: remapSeq(digest.fromSeq, seqMap, sortedOld) } : {}),
            ...(typeof digest.throughSeq === 'number' ? { throughSeq: remapThroughSeq(digest.throughSeq, seqMap, sortedOld) } : {}),
            // The digest's own row, which a forget redacts: that row or none.
            ...(typeof digest.seq === 'number' ? { seq: seqMap.get(digest.seq) } : {}),
            ...(typeof digest.unread === 'string' ? { unread: remapUnread(digest.unread, seqMap, sortedOld) } : {})
          }
        })
      }
      return JSON.stringify(out)
    }
    if (key.startsWith('item:') && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const item = parsed as Record<string, unknown>
      if (typeof item.source === 'number') {
        const mapped = seqMap.get(item.source)
        return JSON.stringify({ ...item, ...(mapped !== undefined ? { source: mapped } : { source: undefined }) })
      }
    }
    if (key.startsWith('progress:') && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const prog = parsed as Record<string, unknown>
      if (typeof prog.seq === 'number') {
        // Its own row, which a forget redacts: that row or none.
        return JSON.stringify({ ...prog, seq: seqMap.get(prog.seq) })
      }
    }
  } catch {
    // Keep original string if not JSON.
  }
  return rawValue
}

function restampPick(
  pick: BotModelPick | null,
  options: readonly BotModelOption[]
): { pick: BotModelPick | null; available: boolean } {
  if (!isPinned(pick)) return { pick, available: true }
  const exact = options.find((opt) => opt.instanceId === pick.instanceId && opt.model === pick.model)
  const fallback =
    exact ??
    options.find((opt) => opt.model === pick.model && opt.credential === 'subscription') ??
    options.find((opt) => opt.model === pick.model)
  if (!fallback) {
    // Keep model id and instanceId without source credentials so About -> Runs on shows "not available" cleanly.
    return {
      pick: {
        instanceId: pick.instanceId,
        model: pick.model,
        ...(pick.effort ? { effort: pick.effort } : {})
      },
      available: false
    }
  }
  const effort = pick.effort && fallback.efforts.includes(pick.effort) ? pick.effort : undefined
  return {
    pick: {
      instanceId: fallback.instanceId,
      model: fallback.model,
      ...(effort ? { effort } : {}),
      ...(fallback.credential ? { credential: fallback.credential } : {}),
      ...(fallback.account ? { account: fallback.account } : {})
    },
    available: true
  }
}

function restampImagePick(
  pick: BotModelPick | null | undefined,
  options: readonly BotImageOption[]
): { pick: BotModelPick | null | undefined; available: boolean } {
  if (!pick || !isPinned(pick)) return { pick, available: true }
  const exact = options.find((opt) => opt.instanceId === pick.instanceId && opt.model === pick.model)
  const fallback = exact ?? options.find((opt) => opt.model === pick.model)
  if (!fallback) {
    return { pick: { instanceId: pick.instanceId, model: pick.model }, available: false }
  }
  return {
    pick: {
      instanceId: fallback.instanceId,
      model: fallback.model,
      ...(fallback.credential ? { credential: fallback.credential } : {}),
      ...(fallback.account ? { account: fallback.account } : {})
    },
    available: true
  }
}

function restampDefinition(
  definition: BotDefinition,
  modelOptions: readonly BotModelOption[],
  imageOptions: readonly BotImageOption[]
): { definition: BotDefinition; modelsNeedPick: boolean } {
  let modelsNeedPick = false
  const main = { ...definition.main }
  if (main.slots) {
    const nextSlots = { ...main.slots }
    for (const key of BOT_MODEL_SLOT_KEYS) {
      const current = nextSlots[key]
      if (isPinned(current)) {
        const res = restampPick(current, modelOptions)
        nextSlots[key] = res.pick
        if (!res.available) modelsNeedPick = true
      }
    }
    if (nextSlots.image) {
      const res = restampImagePick(nextSlots.image, imageOptions)
      nextSlots.image = res.pick ?? null
    }
    if (nextSlots.custom?.length) {
      nextSlots.custom = nextSlots.custom.map((slot) => ({
        ...slot,
        pick: restampPick(slot.pick, modelOptions).pick ?? slot.pick
      }))
    }
    main.slots = nextSlots as BotModelSlots
  }
  return {
    definition: { ...definition, placement: { kind: 'this_computer' }, main },
    modelsNeedPick
  }
}

function assertValidBundle(raw: unknown, expectedTransferId: string): BotTransferBundle {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BotTransferError('transfer_invalid', 'The transferred bot data is invalid.')
  }
  const b = raw as Partial<BotTransferBundle>
  if (b.format !== BOT_TRANSFER_FORMAT && b.format !== BOT_TRANSFER_FORMAT_WITH_ASKS && b.format !== BOT_TRANSFER_FORMAT_WITH_SANDBOX) {
    throw new BotTransferError('transfer_unsupported', 'This bot transfer format is not supported by this version of Mousse.')
  }
  if (b.format === BOT_TRANSFER_FORMAT_WITH_ASKS && (!Array.isArray(b.ownerAsks) || !Array.isArray(b.ownerLaunches)))
    throw new BotTransferError('transfer_invalid', 'The saved asks are missing from this bot transfer.')
  if (b.format === BOT_TRANSFER_FORMAT_WITH_SANDBOX && (!b.sandbox || (b.sandbox.sandbox !== 'on' && b.sandbox.sandbox !== 'off') || !isBotSandboxNetwork(b.sandbox.network) ||
    (b.ownerAsks !== undefined && !Array.isArray(b.ownerAsks)) || (b.ownerLaunches !== undefined && !Array.isArray(b.ownerLaunches))))
    throw new BotTransferError('transfer_invalid', "The bot's command sandbox setting is missing from this bot transfer.")
  if (b.transferId !== expectedTransferId) {
    throw new BotTransferError('transfer_invalid', 'Transfer id does not match the staged bundle.')
  }
  if (!isBotId(b.botId)) {
    throw new BotTransferError('transfer_invalid', 'The transferred bot id is invalid.')
  }
  if (!b.definition || typeof b.definition !== 'object' || b.definition.id !== b.botId) {
    throw new BotTransferError('transfer_invalid', 'The transferred bot definition is missing or invalid.')
  }
  const defProblem = definitionProblem(b.definition)
  if (defProblem) throw new BotTransferError('transfer_invalid', defProblem)
  if (!b.registry || typeof b.registry.createdAt !== 'string' || typeof b.registry.readSeq !== 'number') {
    throw new BotTransferError('transfer_invalid', 'The transferred bot registry data is invalid.')
  }
  if (!Array.isArray(b.grants) || !Array.isArray(b.messages) || !Array.isArray(b.journal) || !Array.isArray(b.memories) || !Array.isArray(b.memoryState)) {
    throw new BotTransferError('transfer_invalid', 'The transferred bot history or memory data is invalid.')
  }
  for (const grant of b.grants) {
    if (!grant || typeof grant.manifest !== 'object' || manifestProblem(grant.manifest)) {
      throw new BotTransferError('transfer_invalid', 'The transferred bot permissions are invalid.')
    }
  }
  if (b.extensionAccounts !== undefined && !(b.extensionAccounts && typeof b.extensionAccounts === 'object' && Object.entries(b.extensionAccounts).every(([id, emails]) =>
    EXTENSION_ID_PATTERN.test(id) && Array.isArray(emails) && emails.every((email) => typeof email === 'string')))) {
    throw new BotTransferError('transfer_invalid', 'The accounts the transferred bot may use are invalid.')
  }
  if (!Array.isArray(b.files) || b.files.length > BOT_TRANSFER_MAX_FILES) {
    throw new BotTransferError('transfer_invalid', 'The transferred file manifest is invalid.')
  }
  for (const file of b.files) {
    if (!file || !isBotTransferFilePath(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== 'string') {
      throw new BotTransferError('transfer_invalid', 'A file entry in the transfer manifest is invalid.')
    }
  }
  return b as BotTransferBundle
}

/**
 * Handles both sides of transferring a personal bot between computers:
 * - Source side: `prepare` (lock, quiesce, export snapshot), `read` (chunked bundle/file read), `finalize` (commit retirement or abort/rollback).
 * - Target side: `importStage` (chunked staging), `importCommit` (verify, atomic DB + files + definition + schedules import), `importAbort` (cleanup).
 */
export class BotTransferService {
  private readonly prepared = new Map<string, PreparedExport>()
  private readonly locksByBot = new Map<string, string>()
  private readonly retiredTransfers = new Set<string>()
  private readonly staged = new Map<string, StagedImport>()
  private readonly stagingRoot: string

  constructor(
    private readonly host: BotTransferHost,
    /** Bytes free on the disk of a folder; undefined when unreadable. */
    private readonly freeBytes: (folder: string) => number | undefined = diskFree
  ) {
    this.stagingRoot = join(host.profileHome, 'bots', 'transfer-staging')
    // What a move had brought when Mousse was cut off: that move is over.
    rmSync(this.stagingRoot, { recursive: true, force: true })
  }

  /**
   * Removes prepared exports and staging directories idle for `BOT_TRANSFER_TTL_MS`. An expired export releases its lock
   * but leaves the bot paused: this computer can't tell whether the target committed the import before the orchestrator
   * went away, and resuming here then would leave two active copies. The owner resumes it (or deletes it) by hand.
   */
  sweep(): void {
    const cutoff = this.host.now() - BOT_TRANSFER_TTL_MS
    for (const [transferId, entry] of [...this.prepared.entries()]) {
      if (entry.touchedAt <= cutoff) {
        this.prepared.delete(transferId)
        if (this.locksByBot.get(entry.botId) === transferId) this.locksByBot.delete(entry.botId)
      }
    }
    for (const [transferId, entry] of [...this.staged.entries()]) {
      if (entry.touchedAt <= cutoff) {
        this.staged.delete(transferId)
        rmSync(entry.dir, { recursive: true, force: true })
      }
    }
  }

  /** Whether `botId` is currently locked by an active outgoing transfer. */
  isTransferring(botId: string): boolean {
    this.sweep()
    return this.locksByBot.has(botId)
  }

  // ------------------------------------------------------------------ Source side

  /** A bot that some device here is kept from arrives private: the other computer has its own devices, and nobody sees a bot they didn't see before. */
  private privateHere(botId: string): { private?: true } {
    return this.host.privacy && !this.host.privacy.every(botId) ? { private: true } : {}
  }

  /**
   * Locks `botId`, stops active work/chat/watchers/browser, pauses schedules temporarily, and snapshots all bot data
   * and file checksums for `transferId`. Idempotent when called again with the same `(botId, transferId)`.
   */
  async prepare(botId: string, transferId: string, by: Starter): Promise<BotTransferPrepared> {
    this.sweep()
    if (!isBotId(botId)) throw new BotTransferError('invalid_params', 'A bot id is required.')
    if (!isBotTransferId(transferId)) throw new BotTransferError('invalid_params', 'A valid transfer id is required.')

    const existing = this.prepared.get(transferId)
    if (existing) {
      if (existing.botId !== botId) throw new BotTransferError('conflict', 'This transfer id belongs to another bot.')
      return {
        transferId,
        botId,
        bundleSize: existing.bundleBytes.length,
        bundleSha256: existing.bundleSha256,
        files: existing.files,
        ...this.privateHere(botId)
      }
    }

    const activeLock = this.locksByBot.get(botId)
    if (activeLock && activeLock !== transferId) {
      throw new BotTransferError('transfer_in_progress', 'This bot is already being moved.')
    }

    // Verify bot exists before locking.
    this.host.definitionOf(botId)
    this.locksByBot.set(botId, transferId)
    let priorPause: { priorPausedReason: BotPauseReason | null; priorPausedUntil: string | null } | undefined
    try {
      priorPause = await this.host.quiesceForTransfer(botId, by)
      const extensionAccounts = await this.host.extensionAccounts?.read(botId)
      const { entries: files, byPath } = await walkBotFiles(this.host.filesFolder(botId))
      const bundle = this.buildExportBundle(botId, transferId, priorPause.priorPausedReason, files)
      if (extensionAccounts) bundle.extensionAccounts = extensionAccounts
      const bundleBytes = Buffer.from(JSON.stringify(bundle), 'utf8')
      if (bundleBytes.length > BOT_TRANSFER_MAX_BUNDLE_BYTES) {
        throw new BotTransferError('transfer_too_large', 'This bot’s history is too large to transfer.')
      }
      const bundleSha256 = sha256OfBuffer(bundleBytes)
      this.prepared.set(transferId, {
        transferId,
        botId,
        bundleBytes,
        bundleSha256,
        files,
        filesByPath: byPath,
        priorPause,
        touchedAt: this.host.now()
      })
      return { transferId, botId, bundleSize: bundleBytes.length, bundleSha256, files, ...this.privateHere(botId) }
    } catch (error) {
      this.locksByBot.delete(botId)
      if (priorPause) {
        try {
          this.host.restoreAfterTransferAbort(botId, priorPause)
        } catch {
          // Best-effort restore on failure.
        }
      }
      throw error
    }
  }

  /** Reads a bounded chunk (`BOT_TRANSFER_CHUNK_BYTES`) of the prepared bundle or one of its files. */
  read(botId: string, transferId: string, kind: 'bundle' | 'file', filePath?: string, offset = 0): BotTransferReadChunk {
    this.sweep()
    const entry = this.prepared.get(transferId)
    if (!entry || entry.botId !== botId) {
      throw new BotTransferError('transfer_not_found', 'This bot transfer is no longer active. Try moving it again.')
    }
    entry.touchedAt = this.host.now()
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new BotTransferError('invalid_params', 'offset must be a non-negative integer.')
    }
    if (kind === 'bundle') {
      const total = entry.bundleBytes.length
      if (offset > total) throw new BotTransferError('invalid_params', 'offset is past the end of the transfer bundle.')
      const end = Math.min(total, offset + BOT_TRANSFER_CHUNK_BYTES)
      const slice = entry.bundleBytes.subarray(offset, end)
      return { dataB64: slice.toString('base64'), offset, total, done: end >= total }
    }
    if (!isBotTransferFilePath(filePath)) {
      throw new BotTransferError('invalid_params', 'A valid file path is required.')
    }
    const file = entry.filesByPath.get(filePath)
    if (!file) {
      throw new BotTransferError('file_not_found', 'That file is not part of this transfer.')
    }
    if (offset > file.size) throw new BotTransferError('invalid_params', 'offset is past the end of the file.')
    const length = Math.min(BOT_TRANSFER_CHUNK_BYTES, file.size - offset)
    const buf = Buffer.alloc(length)
    if (length > 0) {
      const fd = openSync(file.fullPath, 'r')
      try {
        const read = readSync(fd, buf, 0, length, offset)
        if (read !== length) throw new BotTransferError('transfer_io_error', `${filePath} changed during transfer.`)
      } finally {
        closeSync(fd)
      }
    }
    return { dataB64: buf.toString('base64'), offset, total: file.size, done: offset + length >= file.size }
  }

  /**
   * Finalizes a prepared export on the source computer:
   * - `commit`: permanently retires the bot on source (only called after target has committed!).
   * - `abort`: rolls back the lock and restores source pause state, leaving the bot intact.
   */
  async finalize(botId: string, transferId: string, action: 'commit' | 'abort', by: Starter): Promise<BotTransferFinalizeResult> {
    this.sweep()
    if (!isBotId(botId) || !isBotTransferId(transferId)) {
      throw new BotTransferError('invalid_params', 'Invalid bot or transfer id.')
    }
    if (action === 'commit' && this.retiredTransfers.has(transferId)) {
      return { retired: true }
    }
    const entry = this.prepared.get(transferId)
    if (!entry || entry.botId !== botId) {
      if (action === 'abort') return { retired: false }
      throw new BotTransferError('transfer_not_found', 'This bot transfer is no longer active.')
    }
    this.prepared.delete(transferId)
    if (this.locksByBot.get(botId) === transferId) this.locksByBot.delete(botId)
    if (action === 'abort') {
      try {
        this.host.restoreAfterTransferAbort(botId, entry.priorPause)
      } catch {
        // Bot may already be gone.
      }
      return { retired: false }
    }
    await this.host.retireAfterTransfer(botId, by)
    this.retiredTransfers.add(transferId)
    if (this.retiredTransfers.size > 256) {
      const oldest = this.retiredTransfers.values().next().value
      if (oldest) this.retiredTransfers.delete(oldest)
    }
    return { retired: true }
  }

  /** The owner's command sandbox setting the bundle carries (a bot without its row: the held default). */
  private sandboxOf(botId: string): NonNullable<BotTransferBundle['sandbox']> {
    const setting = this.host.store.sandboxSetting(botId) ?? BOT_SANDBOX_DEFAULT
    return { sandbox: setting.sandbox, network: { kind: setting.network.kind }, ...(setting.servers === 'ask' ? { servers: 'ask' as const } : {}) }
  }

  private buildExportBundle(
    botId: string,
    transferId: string,
    priorPausedReason: BotPauseReason | null,
    files: BotTransferFileEntry[]
  ): BotTransferBundle {
    const store = this.host.store
    const entry = this.host.definitions.get(botId)
    if (!entry) throw new BotTransferError('bot_not_found', 'No bot with that id.')
    const published = entry.published ?? entry.draft
    const registry = store.registry(botId)
    if (!registry || registry.deletedAt) throw new BotTransferError('bot_not_found', 'No bot with that id.')

    const folder = this.host.filesFolder(botId)
    const folderReal = existsSync(folder) ? realpathSync(folder) : resolve(folder)

    // Active grant + disabled (`off:*`) grant rows.
    const grants: BotTransferGrantRow[] = store
      .all("SELECT digest, manifest_json, approved_at, revoked_at FROM bot_grants WHERE bot_id = ? AND (revoked_at IS NULL OR revoked_at LIKE 'off:%') ORDER BY grant_id", botId)
      .map((row) => ({
        digest: String(row.digest),
        manifest: JSON.parse(String(row.manifest_json)) as BotManifest,
        approvedAt: String(row.approved_at),
        revokedAt: typeof row.revoked_at === 'string' ? row.revoked_at : null
      }))

    // Chat messages (a chat Group's stay out: nothing there would tell them apart), rewriting attachment and gallery paths inside `filesFolder` to relative POSIX paths.
    const messages = store
      .all(`SELECT * FROM bot_messages WHERE bot_id = ? AND ${NOT_OF_GROUP} ORDER BY seq ASC`, botId)
      .map((row) => {
        const rawAttachments = typeof row.attachments_json === 'string' ? (JSON.parse(row.attachments_json) as Array<Record<string, unknown>>) : null
        const attachments: BotTransferAttachment[] | null = rawAttachments
          ? rawAttachments.map((att) => {
              const name = typeof att.name === 'string' ? att.name : 'file'
              const path = typeof att.path === 'string' ? att.path : ''
              const relPath = path ? toRelativePosix(folderReal, path) : undefined
              return {
                name,
                ...(relPath ? { relPath } : {}),
                ...(att.card === true ? { card: true as const } : {}),
                ...(att.applet ? { applet: att.applet as BotTransferAttachment['applet'] } : {})
              }
            })
          : null
        const rawCards = typeof row.cards_json === 'string' ? (JSON.parse(row.cards_json) as BotCard[]) : null
        const cards: BotCard[] | null = rawCards
          ? rawCards.map((card) => {
              // An offered message (`bot_offer`) leaves without the device it was for: it names a device as this
              // computer knows it, and moved, it waits for no Send anywhere.
              if (card.type === 'offer') return offerCardFor(card, undefined)
              if (card.type === 'settings') return withoutSettingsUndo(card)
              if (card.type !== 'gallery') return card
              return {
                ...card,
                files: card.files.map((file) => {
                  const rel = toRelativePosix(folderReal, file.path)
                  return { ...file, path: rel ?? file.path }
                })
              }
            })
          : null
        return {
          seq: Number(row.seq),
          id: String(row.id),
          at: String(row.at),
          author: row.author as 'owner' | 'bot',
          kind: row.kind as BotTransferBundle['messages'][number]['kind'],
          text: String(row.text),
          chipsJson: String(row.chips_json ?? '[]'),
          askId: typeof row.ask_id === 'string' ? row.ask_id : null,
          error: typeof row.error_json === 'string' ? JSON.parse(row.error_json) : null,
          activationId: typeof row.activation_id === 'string' ? row.activation_id : null,
          attachments,
          clientRequestId: typeof row.client_request_id === 'string' ? row.client_request_id : null,
          replyTo: typeof row.reply_to === 'string' ? row.reply_to : null,
          ownerReaction: typeof row.owner_reaction === 'string' ? row.owner_reaction : null,
          ownerReactionAt: typeof row.owner_reaction_at === 'string' ? row.owner_reaction_at : null,
          questionId: typeof row.question_id === 'string' ? row.question_id : null,
          cards,
          tell: typeof row.tell === 'string' ? (row.tell as 'now' | 'soon' | 'later') : null,
          tellAt: typeof row.tell_at === 'string' ? row.tell_at : null,
          toldAt: typeof row.told_at === 'string' ? row.told_at : null,
          waiting: row.waiting === 1
        }
      })

    const journal = store
      .all('SELECT * FROM bot_journal WHERE bot_id = ? ORDER BY seq ASC', botId)
      .map((row) => ({
        seq: Number(row.seq),
        at: String(row.at),
        kind: row.kind as BotTransferBundle['journal'][number]['kind'],
        lane: typeof row.lane === 'string' ? (row.lane as 'chat' | 'run') : null,
        activationId: typeof row.activation_id === 'string' ? row.activation_id : null,
        threadId: typeof row.thread_id === 'string' ? row.thread_id : null,
        sourceKey: String(row.source_key),
        who: row.who as 'owner' | 'bot' | 'tool' | 'mousse',
        external: Number(row.external ?? 0),
        text: String(row.text),
        keys: String(row.keys ?? ''),
        json: typeof row.json === 'string' ? row.json : null,
        redactedAt: typeof row.redacted_at === 'string' ? row.redacted_at : null
      }))

    const memories = store
      .all('SELECT * FROM bot_memories WHERE bot_id = ? ORDER BY row_id ASC', botId)
      .map((row) => ({
        id: String(row.id),
        version: Number(row.version),
        kind: row.kind as BotTransferBundle['memories'][number]['kind'],
        text: typeof row.text === 'string' ? row.text : null,
        ...(typeof row.secret === 'string' ? { secret: row.secret } : {}),
        textHash: String(row.text_hash),
        learnedAt: String(row.learned_at),
        validFrom: typeof row.valid_from === 'string' ? row.valid_from : null,
        expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
        writtenIn: row.written_in as BotTransferBundle['memories'][number]['writtenIn'],
        sourceSeq: typeof row.source_seq === 'number' ? row.source_seq : null,
        status: row.status as BotTransferBundle['memories'][number]['status'],
        reason: typeof row.reason === 'string' ? row.reason : null
      }))

    const memoryState = store
      .all('SELECT key, value FROM bot_memory_state WHERE bot_id = ? ORDER BY key ASC', botId)
      .map((row) => ({ key: String(row.key), value: String(row.value) }))
      .filter((row) => !isTransientMemoryStateKey(row.key))

    const schedules = this.host.exportSchedules(botId)

    const recentReminderCutoff = new Date(this.host.now() - 24 * 60 * 60_000).toISOString()
    const reminders = store
      .all(
        `SELECT * FROM bot_reminders AS r WHERE r.bot_id = ? AND (r.status = 'waiting'
          OR (r.status = 'delivered' AND (r.delivered_at >= ? OR EXISTS (
            SELECT 1 FROM bot_messages AS m WHERE m.bot_id = r.bot_id AND m.cards_json IS NOT NULL
              AND m.id = json_extract(r.event_json, '$.resultMessageId')
          )))) ORDER BY r.created_at ASC`,
        botId,
        recentReminderCutoff
      )
      .map((row) => ({
        id: String(row.id),
        dueAt: String(row.due_at),
        text: String(row.text),
        workTitle: typeof row.work_title === 'string' ? row.work_title : null,
        workBrief: typeof row.work_brief === 'string' ? row.work_brief : null,
        replyTo: typeof row.reply_to === 'string' ? row.reply_to : null,
        createdAt: String(row.created_at),
        status: row.status as 'waiting' | 'delivered' | 'cancelled',
        deliveredAt: typeof row.delivered_at === 'string' ? row.delivered_at : null,
        messageId: typeof row.message_id === 'string' ? row.message_id : null,
        activationId: typeof row.activation_id === 'string' ? row.activation_id : null,
        wake: Number(row.wake ?? 0),
        event: typeof row.event_json === 'string' ? JSON.parse(row.event_json) : null,
        fired: typeof row.fired_json === 'string' ? JSON.parse(row.fired_json) : null,
        chain: Number(row.chain ?? 0),
        snoozedFrom: typeof row.snoozed_from === 'string' ? row.snoozed_from : null,
        ownerSet: row.owner_set === 0 || row.owner_set === 1 ? (row.owner_set as 0 | 1) : null,
        ownerBegan: (row.owner_began === 1 ? 1 : 0) as 0 | 1,
        webhookRooted: (row.webhook_rooted === 1 ? 1 : 0) as 0 | 1,
        workId: typeof row.work_id === 'string' ? row.work_id : null,
        ...(typeof row.owner_asks_json === 'string' ? { ownerAsks: JSON.parse(row.owner_asks_json) as string[] } : {})
      }))

    const questions = store
      .all('SELECT * FROM bot_questions WHERE bot_id = ? ORDER BY created_at ASC', botId)
      .map((row) => ({
        id: String(row.id),
        activationId: String(row.activation_id),
        dispatchN: Number(row.dispatch_n),
        lane: row.lane as 'chat' | 'run',
        spec: JSON.parse(String(row.spec_json)),
        follow: JSON.parse(String(row.follow_json)),
        status: row.status as BotTransferBundle['questions'][number]['status'],
        answer: typeof row.answer_json === 'string' ? JSON.parse(row.answer_json) : null,
        answerMessage: typeof row.answer_message === 'string' ? row.answer_message : null,
        answeredAt: typeof row.answered_at === 'string' ? row.answered_at : null,
        readAt: typeof row.read_at === 'string' ? row.read_at : null,
        nextAt: typeof row.next_at === 'string' ? row.next_at : null,
        nudges: Number(row.nudges ?? 0),
        messageId: typeof row.message_id === 'string' ? row.message_id : null,
        createdAt: String(row.created_at)
      }))

    const escalations = store
      .all('SELECT * FROM bot_escalations WHERE bot_id = ? ORDER BY created_at ASC', botId)
      .map((row) => ({
        id: String(row.id),
        activationId: String(row.activation_id),
        dispatchN: Number(row.dispatch_n),
        toolCallId: typeof row.tool_call_id === 'string' ? row.tool_call_id : null,
        kind: row.kind as 'escalate' | 'gate' | 'budget',
        permission: JSON.parse(String(row.permission_json)),
        reason: String(row.reason),
        status: (row.status === 'open' ? 'withdrawn' : row.status) as BotTransferBundle['escalations'][number]['status'],
        amount: typeof row.amount === 'number' ? row.amount : null,
        createdAt: String(row.created_at),
        expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
        answeredAt: typeof row.answered_at === 'string' ? row.answered_at : null,
        appliedAt: typeof row.applied_at === 'string' ? row.applied_at : null,
        mode: row.mode as 'wall' | 'ask',
        fingerprint: String(row.fingerprint),
        title: typeof row.title === 'string' ? row.title : null,
        note: typeof row.note === 'string' ? row.note : null,
        messageId: typeof row.message_id === 'string' ? row.message_id : null,
        cooldownUntil: typeof row.cooldown_until === 'string' ? row.cooldown_until : null
      }))

    const actions = store
      .all('SELECT * FROM bot_actions WHERE bot_id = ? ORDER BY created_at ASC', botId)
      .map((row) => {
        const rawStatus = String(row.status)
        // Never carry open/executable unreviewed calls across computers; withdraw them cleanly so history still renders.
        const status =
          rawStatus === 'open' || rawStatus === 'approved' || rawStatus === 'running'
            ? 'withdrawn'
            : (rawStatus as BotTransferBundle['actions'][number]['status'])
        return {
          id: String(row.id),
          callKey: String(row.call_key),
          activationId: String(row.activation_id),
          lane: row.lane as 'chat' | 'run',
          kind: row.kind as 'mcp' | 'secret_fetch',
          targetJson: String(row.target_json),
          argsJson: String(row.args_json),
          argsDigest: String(row.args_digest),
          bindingJson: String(row.binding_json),
          placeJson: typeof row.place_json === 'string' ? row.place_json : null,
          cardJson: typeof row.card_json === 'string' ? row.card_json : null,
          botNote: typeof row.bot_note === 'string' ? row.bot_note : null,
          status,
          resultJson: typeof row.result_json === 'string' ? row.result_json : null,
          messageId: typeof row.message_id === 'string' ? row.message_id : null,
          nextAt: null,
          nudges: Number(row.nudges ?? 0),
          expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
          answeredAt: typeof row.answered_at === 'string' ? row.answered_at : null,
          answeredDevice: typeof row.answered_device === 'string' ? row.answered_device : null,
          createdAt: String(row.created_at),
          ranAt: typeof row.ran_at === 'string' ? row.ran_at : null
        }
      })

    const jobs = store
      .all('SELECT * FROM bot_jobs WHERE bot_id = ? ORDER BY created_at ASC', botId)
      .map((row) => ({
        id: String(row.id),
        activationId: String(row.activation_id),
        threadId: String(row.thread_id),
        title: String(row.title),
        project: typeof row.project === 'string' ? row.project : null,
        request: String(row.request),
        askedBy: row.asked_by as BotTransferBundle['jobs'][number]['askedBy'],
        state: row.state as BotTransferBundle['jobs'][number]['state'],
        line: typeof row.line === 'string' ? row.line : null,
        notices: Number(row.notices ?? 0),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        endedAt: typeof row.ended_at === 'string' ? row.ended_at : null,
        ...(typeof row.owner_ask_id === 'string' ? { ownerAsk: row.owner_ask_id } : {})
      }))

    const ownerAsks = store.all('SELECT * FROM bot_owner_asks WHERE bot_id = ?', botId).map((row) => ({
      ask: String(row.ask_id), messageId: String(row.message_id), ordinal: Number(row.ordinal),
      activationId: String(row.activation_id), item: String(row.item_id), createdAt: String(row.created_at)
    }))
    const ownerLaunches: NonNullable<BotTransferBundle['ownerLaunches']> = store.all(
      "SELECT l.*, a.status AS work_status FROM bot_owner_ask_launches l LEFT JOIN bot_activations a ON a.id = l.work_id WHERE l.bot_id = ?", botId
    ).map((row) => ({
      ask: String(row.ask_id), attempt: Number(row.attempt), activationId: String(row.activation_id),
      callerThreadId: String(row.caller_thread_id), kind: row.kind as 'thread' | 'remote' | 'work' | 'send',
      key: String(row.request_key), destination: String(row.destination),
      // A continuation, a recovery or a handoff leaves as `transferred`, whatever its state here: an older build reads every
      // row as a launch, and must never take a refused continuation for a refused launch it may start again.
      state: ownerAskOperationOf(row.payload_json) === undefined && (row.state === 'launched' || row.state === 'refused' || row.state === 'failed') ? row.state : 'transferred',
      threadId: typeof row.thread_id === 'string' ? row.thread_id : null, runId: typeof row.run_id === 'string' ? row.run_id : null,
      workId: typeof row.work_id === 'string' ? row.work_id : null,
      workEnded: row.work_ended === 1 || row.work_status === 'done' || row.work_status === 'failed' || row.work_status === 'cancelled',
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      ...(ownerAskOperationOf(row.payload_json) ? { operation: ownerAskOperationOf(row.payload_json) } : {}),
      // Its known outcome, for a build that reads `operation`; an unconfirmed one (reserved, uncertain) stays unknown.
      ...((ownerAskOperationOf(row.payload_json) === 'continue' || ownerAskOperationOf(row.payload_json) === 'recover') &&
        (row.state === 'launched' || row.state === 'refused' || row.state === 'failed') ? { operationState: row.state } : {})
    }))

    const usageSince = this.host.now() - BOT_USAGE_WINDOW_MS
    const turnUsage = store
      .all(
        `SELECT * FROM bot_turn_usage WHERE bot_id = ? AND (started_at >= ? OR (activation_id, dispatch_n) IN (
          SELECT activation_id, dispatch_n FROM bot_turn_usage WHERE bot_id = ? AND lane = 'chat' ORDER BY started_at DESC LIMIT 1
        )) ORDER BY started_at ASC`,
        botId,
        usageSince,
        botId
      )
      .map((row) => ({
        activationId: String(row.activation_id),
        dispatchN: Number(row.dispatch_n),
        lane: row.lane as 'chat' | 'run',
        startedBy: String(row.started_by),
        instanceId: typeof row.instance_id === 'string' ? row.instance_id : null,
        model: typeof row.model === 'string' ? row.model : null,
        contextGen: String(row.context_gen),
        freshContext: Number(row.fresh_context),
        startedAt: Number(row.started_at),
        gapMs: typeof row.gap_ms === 'number' ? row.gap_ms : null,
        systemChars: Number(row.system_chars),
        preambleChars: Number(row.preamble_chars),
        promptChars: Number(row.prompt_chars),
        tools: typeof row.tools === 'number' ? row.tools : null,
        toolsChars: typeof row.tools_chars === 'number' ? row.tools_chars : null,
        reports: Number(row.reports),
        input: Number(row.input),
        output: Number(row.output),
        cacheRead: Number(row.cache_read),
        cacheWrite: Number(row.cache_write),
        lastPrompt: typeof row.last_prompt === 'number' ? row.last_prompt : null,
        contextWindow: typeof row.context_window === 'number' ? row.context_window : null,
        cacheTtlMs: typeof row.cache_ttl_ms === 'number' ? row.cache_ttl_ms : null,
        lastRequestAt: typeof row.last_request_at === 'number' ? row.last_request_at : null,
        compactions: Number(row.compactions),
        quotaJson: typeof row.quota_json === 'string' ? row.quota_json : null
      }))

    return {
      format: BOT_TRANSFER_FORMAT_WITH_SANDBOX,
      transferId,
      botId,
      exportedAt: new Date(this.host.now()).toISOString(),
      definition: published,
      ...(entry.draft && entry.draftHash !== (published.revision ?? '') ? { draft: entry.draft } : {}),
      registry: {
        createdAt: registry.createdAt,
        pausedReason: priorPausedReason === 'owner' ? 'owner' : null,
        readSeq: registry.readSeq
      },
      grants,
      messages,
      journal,
      memories,
      memoryState,
      schedules,
      reminders,
      questions,
      escalations,
      actions,
      jobs,
      ...(ownerAsks.length ? { ownerAsks, ownerLaunches } : {}),
      turnUsage,
      files,
      sandbox: this.sandboxOf(botId)
    }
  }

  // ------------------------------------------------------------------ Target side

  /**
   * Stages one chunk of the bundle or of a file of the bot's files folder. The bundle's first chunk opens the move and
   * says how much the files take; it is refused when the disk here has no room for all of it. A few chunks of one file
   * may come out of order, and one that comes again is written again.
   */
  importStage(transferId: string, input: BotTransferPart): BotTransferImportResult {
    this.sweep()
    if (!isBotTransferId(transferId)) throw new BotTransferError('invalid_params', 'A valid transfer id is required.')
    if (!Number.isSafeInteger(input.size) || input.size < 0 || (input.kind === 'bundle' && input.size > BOT_TRANSFER_MAX_BUNDLE_BYTES)) {
      throw new BotTransferError('transfer_too_large', 'The transferred payload exceeds size limits.')
    }
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > input.size || input.offset % BOT_TRANSFER_CHUNK_BYTES !== 0) {
      throw new BotTransferError('invalid_params', 'Invalid chunk offset.')
    }
    const chunk = Buffer.from(input.dataB64, 'base64')
    // Every chunk but the last is whole, so its offset alone says which bytes it holds.
    if (chunk.length !== Math.min(BOT_TRANSFER_CHUNK_BYTES, input.size - input.offset)) {
      throw new BotTransferError('invalid_params', 'Invalid chunk size.')
    }

    const state = this.staged.get(transferId) ?? this.openStage(transferId, input)
    state.touchedAt = this.host.now()

    let target: StagedFile
    if (input.kind === 'bundle') {
      if (state.bundle.size !== input.size) throw new BotTransferError('conflict', 'Transfer bundle size changed mid-transfer.')
      target = state.bundle
    } else {
      if (!isBotTransferFilePath(input.path)) {
        throw new BotTransferError('invalid_params', 'Invalid file path.')
      }
      const existing = state.files.get(input.path)
      if (existing) {
        if (existing.size !== input.size) throw new BotTransferError('conflict', 'File size changed mid-transfer.')
        target = existing
      } else {
        if (state.files.size >= BOT_TRANSFER_MAX_FILES) {
          throw new BotTransferError('transfer_too_large', 'Too many files in transfer.')
        }
        if (input.size > state.unclaimed) {
          throw new BotTransferError('transfer_too_large', 'The transferred payload exceeds size limits.')
        }
        const filesRoot = resolve(join(state.dir, 'files'))
        const fullPath = resolve(join(filesRoot, ...input.path.split('/')))
        if (!fullPath.startsWith(filesRoot + sep)) {
          throw new BotTransferError('invalid_params', 'Invalid file path.')
        }
        mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 })
        target = { fullPath, size: input.size, received: 0, ahead: new Set() }
        state.files.set(input.path, target)
        state.unclaimed -= input.size
      }
    }

    if (input.offset > target.received + BOT_TRANSFER_PARTS_IN_FLIGHT * BOT_TRANSFER_CHUNK_BYTES) {
      throw new BotTransferError('conflict', 'Transfer chunk arrived out of order.')
    }
    try {
      const fd = openSync(target.fullPath, existsSync(target.fullPath) ? 'r+' : 'w', 0o600)
      try {
        if (chunk.length > 0) writeSync(fd, chunk, 0, chunk.length, input.offset)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOSPC' || code === 'EDQUOT') throw this.noRoom(this.freeBytes(state.dir) ?? 0)
      throw error
    }
    if (chunk.length > 0 && input.offset >= target.received && !target.ahead.has(input.offset)) {
      state.toCome -= chunk.length
      target.ahead.add(input.offset)
      while (target.ahead.delete(target.received)) target.received = Math.min(target.size, target.received + BOT_TRANSFER_CHUNK_BYTES)
    }
    return { staged: true, received: target.received }
  }

  /** Opens a move with its bundle's first chunk, once the disk has room for all of it beside its reserve and the other moves. */
  private openStage(transferId: string, input: BotTransferPart): StagedImport {
    if (input.kind !== 'bundle' || input.offset !== 0) {
      throw new BotTransferError('transfer_not_found', 'This bot transfer is no longer active. Try moving it again.')
    }
    const filesBytes = input.filesBytes
    if (filesBytes === undefined || !Number.isSafeInteger(filesBytes) || filesBytes < 0) {
      throw new BotTransferError('invalid_params', 'The size of the files is required.')
    }
    const dir = join(this.stagingRoot, transferId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const toCome = input.size + filesBytes
    const free = this.freeBytes(dir)
    const promised = [...this.staged.values()].reduce((sum, other) => sum + other.toCome, 0)
    if (free !== undefined && free - promised - toCome < ROUTED_STAGE_DISK_RESERVE_BYTES) {
      rmSync(dir, { recursive: true, force: true })
      throw this.noRoom(free)
    }
    const state: StagedImport = {
      transferId,
      dir,
      files: new Map(),
      bundle: { fullPath: join(dir, 'bundle.json'), size: input.size, received: 0, ahead: new Set() },
      unclaimed: filesBytes,
      toCome,
      touchedAt: this.host.now()
    }
    this.staged.set(transferId, state)
    return state
  }

  private noRoom(free: number): BotTransferError {
    const freeBytes = Math.max(0, Math.floor(free))
    return new BotTransferError('stage_no_room', stageNoRoomText(freeBytes), { freeBytes })
  }

  /** Aborts a staged import and removes any temporary files on the target computer. */
  importAbort(transferId: string): BotTransferImportResult {
    if (!isBotTransferId(transferId)) throw new BotTransferError('invalid_params', 'A valid transfer id is required.')
    const state = this.staged.get(transferId)
    this.staged.delete(transferId)
    rmSync(state?.dir ?? join(this.stagingRoot, transferId), { recursive: true, force: true })
    return { aborted: true }
  }

  /**
   * Verifies the staged bundle and all staged files, checks permissions and conflicts, then atomically imports the bot
   * into this computer's `bots.db`, definitions, files folder, schedules, and whether it is private. Idempotent on `transferId`.
   */
  async importCommit(
    transferId: string,
    input: {
      bundleSize: number
      bundleSha256: string
      fileCount: number
      private?: true
    }
  ): Promise<BotTransferImportResult> {
    this.sweep()
    if (!isBotTransferId(transferId)) throw new BotTransferError('invalid_params', 'A valid transfer id is required.')

    // Idempotent retry: already committed under this transferId.
    const already = this.host.store.get('SELECT bot_id FROM bot_memory_state WHERE key = ?', `transfer:${transferId}`)
    if (already && typeof already.bot_id === 'string') {
      this.cleanupStage(transferId)
      return { imported: true, bot: this.host.summaryOf(already.bot_id) }
    }

    const state = this.staged.get(transferId)
    if (!state || state.bundle.received !== input.bundleSize) {
      throw new BotTransferError('transfer_incomplete', 'The transfer bundle has not finished arriving.')
    }
    const bundleBytes = readFileSync(state.bundle.fullPath)
    if (bundleBytes.length !== input.bundleSize || sha256OfBuffer(bundleBytes) !== input.bundleSha256) {
      throw new BotTransferError('transfer_corrupt', 'The transfer bundle failed verification. Try moving the bot again.')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bundleBytes.toString('utf8'))
    } catch {
      throw new BotTransferError('transfer_corrupt', 'The transfer bundle could not be read.')
    }
    const bundle = assertValidBundle(parsed, transferId)
    if (bundle.files.length !== input.fileCount) {
      throw new BotTransferError('transfer_incomplete', 'Not all bot files arrived.')
    }

    // Verify every file's size and SHA-256 before writing anything to the live profile.
    for (const file of bundle.files) {
      const staged = state.files.get(file.path)
      if (!staged || staged.received !== file.size || !existsSync(staged.fullPath)) {
        throw new BotTransferError('transfer_incomplete', `${file.path} has not finished arriving.`)
      }
      // The hour of a long check is no idle time (`sweep`).
      state.touchedAt = this.host.now()
      if (statSync(staged.fullPath).size !== file.size || (await sha256OfFile(staged.fullPath)) !== file.sha256) {
        throw new BotTransferError('transfer_corrupt', `${file.path} failed verification. Try moving the bot again.`)
      }
    }

    const botId = bundle.botId
    // Clean up any previously deleted tombstone with this botId, or refuse if an active bot already exists.
    await this.host.purgeTombstoneForImport(botId)

    // Re-stamp model picks against this computer's available entries.
    const modelOptions = (await this.host.modelOptions?.().catch(() => [])) ?? []
    const imageOptions = (await this.host.imageOptions?.().catch(() => [])) ?? []
    const { definition: stampedDef, modelsNeedPick } = restampDefinition(bundle.definition, modelOptions, imageOptions)
    const stampedDraft = bundle.draft ? restampDefinition(bundle.draft, modelOptions, imageOptions).definition : undefined

    const targetFilesFolder = this.host.filesFolder(botId)
    let wroteFiles = false
    let wroteDef = false
    let wroteAccess = false
    let wroteRows = false

    try {
      // 1. Put the verified files into `<profile>/bots/files/<botId>/`: linked, so a large one takes no second copy on the
      // disk, and copied only where the disk can't link.
      mkdirSync(targetFilesFolder, { recursive: true, mode: 0o700 })
      wroteFiles = true
      const filesRoot = realpathSync(targetFilesFolder)
      for (const file of bundle.files) {
        const staged = state.files.get(file.path)!
        const dest = resolve(join(filesRoot, ...file.path.split('/')))
        if (!dest.startsWith(filesRoot + sep)) throw new BotTransferError('transfer_invalid', 'Invalid destination file path.')
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
        try {
          linkSync(staged.fullPath, dest)
        } catch {
          await copyFile(staged.fullPath, dest)
        }
      }

      // 2. A private bot is private BEFORE it is published into `bots.db`, so nobody else sees it even briefly.
      if (this.host.privacy) {
        this.host.privacy.set(botId, input.private === true)
        wroteAccess = true
      }

      // Its account limits hold before its permissions do, for the same reason.
      if (bundle.extensionAccounts) await this.host.extensionAccounts?.write(botId, bundle.extensionAccounts)

      // 3. Publish definition revision and save draft.
      const published = this.host.definitions.publishRevision(stampedDef)
      this.host.definitions.save(stampedDraft ?? published)
      wroteDef = true

      // 4. Atomically insert all `bots.db` state in one SQLite transaction.
      const store = this.host.store
      const importedAt = new Date(this.host.now()).toISOString()
      store.db.transaction(() => {
        store.run(
          'INSERT INTO bot_registry(bot_id, revision, created_at, paused_reason, read_seq) VALUES(?, ?, ?, ?, 0)',
          botId,
          published.revision!,
          bundle.registry.createdAt,
          bundle.registry.pausedReason
        )

        // The owner's command sandbox setting; one from before it (format 1 or 2) gets the default, off, as every first
        // setting does (`BOT_SANDBOX_DEFAULT`). Support is checked again here when its first turn starts.
        const sandbox = bundle.sandbox ?? BOT_SANDBOX_DEFAULT
        store.run("INSERT INTO bot_sandbox(bot_id, sandbox, network_json, servers, revision, updated_at) VALUES(?, ?, ?, ?, 1, ?) ON CONFLICT(bot_id) DO UPDATE SET sandbox = excluded.sandbox, network_json = excluded.network_json, servers = excluded.servers, revision = 1, updated_at = excluded.updated_at",
          botId, sandbox.sandbox, JSON.stringify({ kind: sandbox.network.kind }), sandbox.servers === 'ask' ? 'ask' : 'inside', new Date(this.host.now()).toISOString())

        // Grants (active + off:*).
        for (const grant of bundle.grants) {
          const manifest = canonicalManifest(grant.manifest)
          store.run(
            'INSERT INTO bot_grants(bot_id, digest, manifest_json, approved_at, revoked_at) VALUES(?, ?, ?, ?, ?)',
            botId,
            grant.digest,
            JSON.stringify(manifest),
            grant.approvedAt,
            grant.revokedAt
          )
        }

        // Journal (preserving order, recording oldSeq -> newSeq for remapping).
        const journalSeqMap = new Map<number, number>()
        const sortedOldJournal: number[] = []
        const findingSeqMap = new Map<number, number>()
        for (const row of bundle.journal) {
          const digest = row.sourceKey.startsWith(CHAT_DIGEST_KEY) && !row.redactedAt
          store.run(
            `INSERT INTO bot_journal(bot_id, at, kind, lane, activation_id, thread_id, source_key, who, external, text, keys, json, redacted_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            botId,
            row.at,
            row.kind,
            row.lane,
            row.activationId,
            row.threadId,
            row.sourceKey,
            row.who,
            row.external,
            digest ? remapCitations(row.text, journalSeqMap) : row.text,
            row.keys,
            isEvidenceRow(row) ? remapEvidenceJson(row.json, journalSeqMap) : digest ? remapDigestJson(row.json, journalSeqMap, sortedOldJournal) : row.json,
            row.redactedAt
          )
          const inserted = store.get('SELECT last_insert_rowid() AS seq')
          const newSeq = Number(inserted?.seq ?? 0)
          journalSeqMap.set(row.seq, newSeq)
          sortedOldJournal.push(row.seq)
          if (isEvidenceRow(row) && !row.redactedAt) findingSeqMap.set(row.seq, newSeq)
        }

        // Memories (remapping source_seq; FTS5 trigger indexes automatically).
        for (const row of bundle.memories) {
          const sourceSeq = row.sourceSeq !== null ? (journalSeqMap.get(row.sourceSeq) ?? null) : null
          store.run(
            `INSERT INTO bot_memories(id, version, bot_id, kind, text, secret, text_hash, learned_at, valid_from, expires_at, written_in, source_seq, status, reason)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            row.version,
            botId,
            row.kind,
            row.text,
            row.secret ?? null,
            row.textHash,
            row.learnedAt,
            row.validFrom,
            row.expiresAt,
            row.writtenIn,
            sourceSeq,
            row.status,
            row.reason
          )
        }

        // Memory state (open items, chat_summary, window_start_seq, changelog_seen, etc.), remapping journal seqs.
        for (const row of bundle.memoryState) {
          if (isTransientMemoryStateKey(row.key)) continue
          const key = row.key.startsWith('review:') ? remapReviewKey(row.key, findingSeqMap) : row.key
          if (key === undefined) continue
          const value = remapMemoryStateValue(row.key, row.value, journalSeqMap, sortedOldJournal)
          store.run('INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, key, value)
        }
        // A thread it left here before it moved away can't be gone on in, nor copied into its history again.
        endSessionsInTx(store.db, botId, 'history')
        // Idempotency marker for this transfer.
        store.run(
          'INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)',
          botId,
          `transfer:${transferId}`,
          JSON.stringify({ botId, importedAt })
        )

        // Messages (rewriting file paths to target files folder, remapping read_seq, avoiding notification flood).
        let mappedReadSeq = 0
        for (const row of bundle.messages) {
          const attachments = row.attachments
            ? row.attachments.map((att) => {
                const path = att.relPath ? join(filesRoot, ...att.relPath.split('/')) : ''
                return {
                  name: att.name,
                  path,
                  ...(att.card ? { card: true as const } : {}),
                  ...(att.applet ? { applet: att.applet } : {})
                }
              })
            : null
          const cards = row.cards
            ? row.cards.map((card) => {
                // Undo would write the settings of the computer the bot comes from.
                if (card.type === 'settings') return withoutSettingsUndo(card)
                if (card.type !== 'gallery') return card
                return {
                  ...card,
                  files: card.files.map((file) => ({
                    ...file,
                    path: isBotTransferFilePath(file.path) ? join(filesRoot, ...file.path.split('/')) : file.path
                  }))
                }
              })
            : null
          // Mark already-pending notifications as told on import so historical messages never trigger a banner flood.
          const toldAt = row.toldAt ?? (row.tell ? row.tellAt ?? row.at : null)
          store.run(
            `INSERT INTO bot_messages(id, bot_id, at, author, kind, text, chips_json, ask_id, error_json, activation_id, attachments_json, client_request_id, reply_to, owner_reaction, owner_reaction_at, question_id, cards_json, tell, tell_at, told_at, waiting)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            botId,
            row.at,
            row.author,
            row.kind,
            row.text,
            row.chipsJson,
            row.askId,
            row.error ? JSON.stringify(row.error) : null,
            row.activationId,
            attachments ? JSON.stringify(attachments) : null,
            row.clientRequestId,
            row.replyTo,
            row.ownerReaction,
            row.ownerReactionAt,
            row.questionId,
            cards ? JSON.stringify(cards) : null,
            row.tell,
            row.tellAt,
            toldAt,
            row.waiting ? 1 : 0
          )
          const inserted = store.get('SELECT last_insert_rowid() AS seq')
          const newSeq = Number(inserted?.seq ?? 0)
          if (row.seq <= bundle.registry.readSeq) mappedReadSeq = newSeq
        }
        if (mappedReadSeq > 0) {
          store.run('UPDATE bot_registry SET read_seq = ? WHERE bot_id = ?', mappedReadSeq, botId)
        }

        // Questions.
        for (const row of bundle.questions) {
          store.run(
            `INSERT INTO bot_questions(id, bot_id, activation_id, dispatch_n, lane, spec_json, follow_json, status, answer_json, answer_message, answered_at, read_at, next_at, nudges, message_id, created_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            botId,
            row.activationId,
            row.dispatchN,
            row.lane,
            JSON.stringify(row.spec),
            JSON.stringify(row.follow),
            row.status,
            row.answer ? JSON.stringify(row.answer) : null,
            row.answerMessage,
            row.answeredAt,
            row.readAt,
            row.nextAt,
            row.nudges,
            row.messageId,
            row.createdAt
          )
        }

        // Escalations (asks).
        for (const row of bundle.escalations) {
          store.run(
            `INSERT INTO bot_escalations(id, bot_id, activation_id, dispatch_n, tool_call_id, kind, permission_json, reason, status, amount, created_at, expires_at, answered_at, applied_at, mode, fingerprint, title, note, message_id, cooldown_until)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            botId,
            row.activationId,
            row.dispatchN,
            row.toolCallId,
            row.kind,
            JSON.stringify(row.permission),
            row.reason,
            row.status,
            row.amount,
            row.createdAt,
            row.expiresAt,
            row.answeredAt,
            row.appliedAt,
            row.mode,
            row.fingerprint,
            row.title,
            row.note,
            row.messageId,
            row.cooldownUntil
          )
        }

        // Historical action cards (never executable).
        for (const row of bundle.actions) {
          store.run(
            `INSERT INTO bot_actions(id, call_key, bot_id, activation_id, lane, kind, target_json, exec_args, args_json, args_digest, binding_json, place_json, card_json, bot_note, status, result_json, message_id, next_at, nudges, expires_at, answered_at, answered_device, created_at, ran_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            row.callKey,
            botId,
            row.activationId,
            row.lane,
            row.kind,
            row.targetJson,
            row.argsJson,
            row.argsDigest,
            row.bindingJson,
            row.placeJson,
            row.cardJson,
            row.botNote,
            row.status,
            row.resultJson,
            row.messageId,
            row.nextAt,
            row.nudges,
            row.expiresAt,
            row.answeredAt,
            row.answeredDevice,
            row.createdAt,
            row.ranAt
          )
        }

        // Waiting & recent reminders / wakes.
        for (const row of bundle.reminders) {
          store.run(
            `INSERT INTO bot_reminders(id, bot_id, due_at, text, work_title, work_brief, reply_to, created_at, status, delivered_at, message_id, activation_id, wake, event_json, fired_json, chain, snoozed_from, owner_set, owner_began, webhook_rooted, work_id, owner_asks_json)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            botId,
            row.dueAt,
            row.text,
            row.workTitle,
            row.workBrief,
            row.replyTo,
            row.createdAt,
            row.status,
            row.deliveredAt,
            row.messageId,
            row.activationId,
            row.wake,
            row.event ? JSON.stringify(row.event) : null,
            row.fired ? JSON.stringify(row.fired) : null,
            row.chain,
            row.snoozedFrom,
            row.ownerSet,
            row.ownerBegan === 1 ? 1 : 0,
            row.webhookRooted === 1 ? 1 : 0,
            row.workId,
            row.ownerAsks ? JSON.stringify(row.ownerAsks) : null
          )
        }

        // Jobs ledger.
        for (const row of bundle.jobs) {
          store.run(
            `INSERT INTO bot_jobs(id, bot_id, activation_id, thread_id, title, project, request, asked_by, state, line, notices, created_at, updated_at, ended_at, owner_ask_id)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            botId,
            row.activationId,
            row.threadId,
            row.title,
            row.project,
            row.request,
            row.askedBy,
            row.state,
            row.line,
            row.notices,
            row.createdAt,
            row.updatedAt,
            row.endedAt,
            row.ownerAsk ?? null
          )
        }

        for (const row of bundle.ownerAsks ?? []) {
          store.run('INSERT INTO bot_owner_asks(ask_id, bot_id, message_id, ordinal, activation_id, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            row.ask, botId, row.messageId, row.ordinal, row.activationId, row.item, row.createdAt)
        }
        for (const row of bundle.ownerLaunches ?? []) {
          // The original computer owns the create/send receipts. No request payload moves with the bot, only whether the
          // row continued the ask rather than launching it.
          store.run(
            `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, state, thread_id, run_id, work_id, work_ended, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.ask, row.attempt, botId, row.activationId, row.callerThreadId, row.kind, row.key, row.destination,
            row.operation === 'continue' || row.operation === 'recover' || row.operation === 'handoff' ? JSON.stringify({ $op: row.operation }) : '{}',
            // A launch keeps its known state; a continuation or recovery its known outcome (`operationState`); anything
            // unconfirmed, and a handoff, arrives `transferred`.
            row.operation === undefined
              ? (row.state === 'launched' || row.state === 'refused' || row.state === 'failed' ? row.state : 'transferred')
              : (row.operation !== 'handoff' && (row.operationState === 'launched' || row.operationState === 'refused' || row.operationState === 'failed') ? row.operationState : 'transferred'),
            row.threadId, row.runId ?? null, row.workId, row.workEnded === true ? 1 : 0, row.createdAt, row.updatedAt
          )
        }

        // Turn usage history.
        for (const row of bundle.turnUsage) {
          store.run(
            `INSERT INTO bot_turn_usage(activation_id, dispatch_n, bot_id, lane, started_by, instance_id, model, context_gen, fresh_context, started_at, gap_ms, system_chars, preamble_chars, prompt_chars, tools, tools_chars, reports, input, output, cache_read, cache_write, last_prompt, context_window, cache_ttl_ms, last_request_at, compactions, quota_json)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.activationId,
            row.dispatchN,
            botId,
            row.lane,
            row.startedBy,
            row.instanceId,
            row.model,
            row.contextGen,
            row.freshContext,
            row.startedAt,
            row.gapMs,
            row.systemChars,
            row.preambleChars,
            row.promptChars,
            row.tools,
            row.toolsChars,
            row.reports,
            row.input,
            row.output,
            row.cacheRead,
            row.cacheWrite,
            row.lastPrompt,
            row.contextWindow,
            row.cacheTtlMs,
            row.lastRequestAt,
            row.compactions,
            row.quotaJson
          )
        }
      })
      wroteRows = true

      // 5. Create fresh home thread on target.
      this.host.ensureHome(botId, published.name)

      // 6. Recreate schedules on target (re-stamping any per-schedule model pick if available).
      const schedules = bundle.schedules.map((sched) => {
        if (!sched.pick) return sched
        const res = restampPick(sched.pick, modelOptions)
        return { ...sched, ...(res.pick ? { pick: res.pick } : {}) }
      })
      this.host.importSchedules(botId, schedules)

      this.cleanupStage(transferId)
      this.host.notifyBotImported(botId)
      return {
        imported: true,
        bot: this.host.summaryOf(botId),
        ...(modelsNeedPick ? { modelsNeedPick: true } : {})
      }
    } catch (error) {
      // Rollback any filesystem/access side effects if DB commit or setup failed. Rows already committed go too, with
      // the transfer marker among them: a retry then imports again instead of answering a half-made bot.
      if (wroteRows) {
        try { await this.host.discardImport(botId) } catch { /* the rows stay; the next import of this bot refuses */ }
      }
      if (wroteFiles) rmSync(targetFilesFolder, { recursive: true, force: true })
      if (wroteDef) {
        try { this.host.definitions.remove(botId) } catch { /* best-effort */ }
      }
      if (wroteAccess) {
        try { this.host.privacy?.dropBots((id) => id !== botId) } catch { /* best-effort */ }
      }
      this.cleanupStage(transferId)
      if (error instanceof BotTransferError) throw error
      if (error instanceof BotDefinitionError) throw new BotTransferError(error.code, error.message)
      throw error
    }
  }

  private cleanupStage(transferId: string): void {
    const state = this.staged.get(transferId)
    this.staged.delete(transferId)
    rmSync(state?.dir ?? join(this.stagingRoot, transferId), { recursive: true, force: true })
  }

  /**
   * Shutting down drops prepared exports without resuming their bots, as an expired one does (`sweep`): the target may
   * have committed while this computer was waiting for `finalize`.
   */
  close(): void {
    this.prepared.clear()
    this.locksByBot.clear()
    for (const entry of this.staged.values()) {
      rmSync(entry.dir, { recursive: true, force: true })
    }
    this.staged.clear()
  }
}
