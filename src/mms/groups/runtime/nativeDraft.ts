import { digest } from '../abilities/inputs'
import { approvalDraftGrant } from './approvalDraftGrant'
import { approvalAudience } from './nativeApprovals'
import type { GroupAudience } from '../../../shared/groupPermissions'
import { visible } from '../approvals/answer'
import type { livePersonal, PersonalProfile } from './livePersonal'

export const draftOps = ['groups.approvals.draft.context', 'groups.approvals.draft.supply',
  'groups.approvals.draft.fail'] as const
export type DraftOp = typeof draftOps[number]
type Row = Record<string, unknown>
type Runner = ReturnType<NonNullable<PersonalProfile['drafts']>>
const row = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const version = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_:.-]{1,256}$/.test(v)
const day = 86400000

function readContext(value: Row, groupId: string, jobId: string, stay: string) {
  const { bot, requestId, askerId, question, issued, expires, audience, selection } = value
  const now = Date.now()
  if (value.jobId !== jobId || value.groupId !== groupId || !id(requestId) || !id(askerId) ||
      !id(value.channelId) || !id(value.conversationId) || !id(value.messageId) ||
      value.ownerId !== stay || !hash(value.questionVersion) ||
      !version(value.rightsVersion) || !version(value.sourceVersion) ||
      typeof question !== 'string' || !question.trim() || question.length > 16384 || !visible(question) ||
      typeof value.askerName !== 'string' || Object.keys(value).length !== 18 ||
      !row(bot) || !id(bot.botId) || typeof bot.mousseBotId !== 'string' || !bot.mousseBotId ||
      !hash(bot.keyHash) || !id(bot.runnerDeviceId) ||
      !row(audience) || audience.unconfirmed !== undefined || !Number.isSafeInteger(audience.version) ||
      !Array.isArray(audience.readers) || !Array.isArray(audience.bots) ||
      Object.keys(bot).length !== 4 || !row(selection) ||
      Object.keys(selection).some(k => k !== 'memberIds' && k !== 'withoutOthersSource') ||
      ('withoutOthersSource' in selection && selection.withoutOthersSource !== true) ||
      ('memberIds' in selection && (!Array.isArray(selection.memberIds) || !selection.memberIds.every(id) ||
        new Set(selection.memberIds).size !== selection.memberIds.length)) ||
      typeof issued !== 'number' || !Number.isSafeInteger(issued) || issued <= 0 || issued > now ||
      typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= now || expires - issued > day) return
  approvalAudience({ audience: audience as unknown as GroupAudience, conversationId: value.conversationId,
    botId: bot.botId, askerId, askerName: value.askerName })
  return { groupId, requestId, askerId, question, botId: bot.botId, localBotId: bot.mousseBotId,
    sourceVersion: digest(value), expires }
}

export async function nativeDraft(groupId: string, jobId: string, run: Runner,
  owner: Awaited<ReturnType<typeof livePersonal>>, still: () => boolean,
  call: (op: DraftOp, input: Row, guard: () => boolean) => Promise<Row>,
  uncapped?: () => boolean) {
  const { lifetime } = owner.port
  let expires = Infinity
  let authorized = false
  let pin: string | undefined
  const current = () => still() && !lifetime.aborted && Date.now() < expires
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new AbortController()
  try {
    await run(jobId, {
      signal: AbortSignal.any([lifetime, expired.signal]),
      uncapped,
      async verify(signal) {
        // A failed context read (including cannot_check) is native-owned.
        // Never turn it into a terminal model failure.
        authorized = false
        if (!current() || signal.aborted) return
        const reply = await call(draftOps[0], { jobId }, current)
        const context = readContext(reply, groupId, jobId, owner.port.stay)
        if (!context || !current()) return
        if (!timer) {
          expires = context.expires
          timer = setTimeout(() => expired.abort(), expires - Date.now())
          timer.unref()
        }
        const grant = await approvalDraftGrant(owner, context, signal)
        if (!grant || !current() || (pin && pin !== grant.sourceVersion)) return
        pin = grant.sourceVersion
        authorized = true
        return grant
      },
      async supply(answer, guard) {
        const allowed = () => authorized && current() && guard()
        if (!allowed()) return
        if (answer.nothing) {
          await call(draftOps[2], { jobId, reason: answer.nothing === 'not_found' ? 'not_found' : 'failed' }, allowed)
        } else {
          // Recheck right before sending: a downgrade restores the 4,000-character cap before anything is written.
          if ([...answer.text].length > 4000 && uncapped?.() !== true) {
            await call(draftOps[2], { jobId, reason: 'failed' }, allowed)
            return
          }
          await call(draftOps[1], { jobId, text: answer.text, files: [] }, allowed)
        }
      }
    })
  } finally {
    clearTimeout(timer)
  }
}
