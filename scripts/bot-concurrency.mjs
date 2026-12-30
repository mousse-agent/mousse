#!/usr/bin/env node
/**
 * Send a personal bot timed messages without waiting for its answers, in a throwaway Mousse home, and measure what ran at
 * the same time. For "Release evidence" in docs/plans/bot-persistent-workers.md; `bot-e2e.mjs` is for one turn at a time.
 *
 *   node scripts/bot-concurrency.mjs --home <throwaway home> --scenario <file.json> [--repo <checkout>] [--build]
 *        [--model haiku] [--instance claude] [--effort <level>] [--local-model http://127.0.0.1:<port>] [--bot <id>]
 *        [--timeout 900] [--idle-watch 0] [--out report.json] [--keep-running]
 *
 * The scenario. Every message is invented: no real people, accounts or data. `"synthetic": true` says so.
 *
 *   { "synthetic": true, "description": "What the bot is for (optional)", "messages": [
 *     { "id": "flights", "atMs": 0,   "text": "Compare three made-up fares ..." },
 *     { "id": "hotel",   "atMs": 400, "text": "Also draft a note to the hotel ...", "replyTo": "flights" } ] }
 *
 * `atMs` counts from the first send. `replyTo` names an earlier message, and waits for that one to be saved (never for an
 * answer). `lateMs` in the report is how far a send slipped. `"spoken": true` sends it as voice chat does.
 *
 * To reply to what the bot said, use `replyToAnswer` instead. That message alone waits for the bot's answer to the earlier
 * one it names, then quotes it. Its `atMs` is the earliest it goes; every other message keeps its own time:
 *
 *     { "id": "mockups", "atMs": 0,   "text": "Sketch two invented logos ..." },
 *     { "id": "rivers",  "atMs": 400, "text": "Unrelated: name two made-up rivers." },
 *     { "id": "pick",    "atMs": 500, "text": "Use the other one.", "replyToAnswer": "mockups" }
 *
 * The answer is read from the service's receipts, never guessed: the report of the work or thread that message started,
 * else the one reply of its turn. Hand-off lines, notices, errors, questions and approvals are not answers. With no
 * answer, or more than one, the message is not sent and its `error` says why. `target` in the report names the reply by
 * id, and nothing is sent after `--timeout`. So ask for one outcome in a message you will reply to the answer of.
 *
 * A baseline. Run the same scenario, model, effort and instance on another checkout with a home of its own, then compare
 * the two reports. `conditions` must match apart from `commit` and `dirty`:
 *
 *   node scripts/bot-concurrency.mjs --home /tmp/bot-comparison/new  --scenario s.json --build --out /tmp/bot-comparison/new.json
 *   node scripts/bot-concurrency.mjs --home /tmp/bot-comparison/base --scenario s.json --build --out /tmp/bot-comparison/base.json --repo <master checkout>
 *
 * - It spends real tokens on `--instance`'s own sign-in, except with `--local-model`: a model server on this computer that
 *   answers as Ollama does (`XDEV_MODEL_PORT=<port> node scripts/xdev-e2e/fake-model.mjs` is a free one for a rehearsal).
 * - The home is new, empty, or one this script made for the same checkout (`--bot` goes on with a bot there, for a second
 *   scenario after a restart). Any other folder is refused, and so are the real `~/.mousse`, what is in it and `$MOUSSE_HOME`.
 * - What the owner sees. Each message has three fields, in ms from its send, for the chat turn that took it. `firstWordMs`:
 *   its first words reached this script, streamed or posted, whichever came first. `firstWords`: what that row said in the
 *   end, cut to 160 characters, so a person can tell "On it" from an answer. `lastWordMs`: its reply was posted. They come
 *   over the events a desktop window follows (`thread.message`, `thread.message-updated`, `bots.message`), read as its
 *   chat reads them (`liveReplyText`). Tool rows, thinking, hidden rows, cards that ask, and a row that ended with nothing
 *   to show (`[SILENT]`) are not words.
 * - A field is `null` when there was no such thing: words that were shown but never posted have no `lastWordMs`. The
 *   medians and p90s in `timing` (p90 is the slowest of fewer than ten) leave a `null` out, so read them with
 *   `withoutFirstWord`. The report of work the turn started comes from another turn: only `firstReplyMs` counts it, from a
 *   look at the chat every 250 ms.
 * - A message can join a turn that already runs (`binding.joinedRunningTurn`). Only words that began after its send count,
 *   and they can still be about an earlier message: read `firstWords`.
 * - The work spans name the requested and actual worker, including when the bot had to start fresh.
 * - The service is started for the run and stopped after it, unless `--keep-running`. The home stays; delete it yourself.
 * - `--idle-watch <seconds>` watches after everything ended and counts the turns that start then, with no new message.
 * - `waiting_on_owner` means a new question or approval stayed open when activity stopped. `waitsOnOwner` includes
 *   older cards too. The script never answers them.
 * - The report has the bot's words and file names, with sign-in values and home paths taken out. Prompts, file contents and
 *   the service's credentials are never copied into it, but the bot can quote what it was told: read it before sharing.
 * - Cost. `usage.costUsd` is what this scenario cost, or `null` when any part of it has no price of its own; `usage.cost` then
 *   says why (`gaps`) and how much is known (`knownUsd`, never a total). Compare two runs on cost only when both have
 *   `usage.cost.complete`. `chatUsd` and `workUsd` stay when their own turns are all priced. The service keeps one sum per
 *   piece of work, so work that reports usage more than once (a retry, a resume, subagents, a runtime that reports each
 *   request) can't be shown to be priced in full, and neither can threads.
 * - `unavailable` names what was not measured, or only in part. A value that is missing is `null`, never 0.
 *
 * Exit code: 0 when every message was answered and all work ended, 1 when not (the report is still written), 2 for a
 * refused home or bad arguments.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { redactSecrets } from '../src/shared/errors.ts'
import { loadLocalMmsClient } from './load-local-mms-client.mjs'

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MARKER = '.bot-concurrency.json'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// --- what it takes ------------------------------------------------------------------------------------------

/** `path` with its links resolved, as far as it exists. */
function realPath(path) {
  const whole = resolve(path)
  try {
    return realpathSync.native(whole)
  } catch {
    const parent = dirname(whole)
    return parent === whole ? whole : join(realPath(parent), basename(whole))
  }
}

const within = (parent, path) => {
  // macOS and Windows ignore case.
  const fold = (value) => (process.platform === 'linux' ? value : value.toLowerCase())
  const rest = relative(fold(parent), fold(path))
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

/** The throwaway home, made and marked for `repo`; throws for a home that is not this script's to use. */
export function claimHome(path, repo, env = process.env) {
  const home = realPath(path)
  const real = [join(homedir(), '.mousse'), join(userInfo().homedir, '.mousse'), ...(env.MOUSSE_HOME ? [env.MOUSSE_HOME] : [])].map(realPath)
  if (real.some((one) => within(one, home) || within(home, one))) throw new Error('refusing a real Mousse home: pick a new, empty folder')
  const checkout = realPath(repo)
  const marker = join(home, MARKER)
  if (existsSync(marker)) {
    if (JSON.parse(readFileSync(marker, 'utf8')).repo !== checkout) throw new Error('that home belongs to another checkout: give each checkout its own')
    return home
  }
  if (existsSync(home) && readdirSync(home).length) throw new Error('refusing a folder that is not empty and that this script did not make')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(marker, JSON.stringify({ repo: checkout }))
  return home
}

export function readScenario(raw) {
  const scenario = JSON.parse(raw)
  const bad = (why) => { throw new Error(`scenario: ${why}`) }
  if (scenario?.synthetic !== true) bad('needs "synthetic": true, which says that nothing in it is real data')
  if (!Array.isArray(scenario.messages) || !scenario.messages.length) bad('needs messages')
  const seen = new Set()
  let last = 0
  for (const message of scenario.messages) {
    const unknown = Object.keys(message).find((key) => !['id', 'atMs', 'text', 'replyTo', 'replyToAnswer', 'spoken'].includes(key))
    if (unknown) bad(`unknown field "${unknown}"`)
    if (typeof message.id !== 'string' || !message.id || seen.has(message.id)) bad('each message needs an id of its own')
    if (typeof message.text !== 'string' || !message.text.trim()) bad(`${message.id} needs text`)
    if (!Number.isFinite(message.atMs) || message.atMs < last) bad(`${message.id} needs atMs, in order from 0`)
    if (message.spoken !== undefined && message.spoken !== true) bad(`${message.id} takes "spoken": true, or leaves it out`)
    if (message.replyTo !== undefined && message.replyToAnswer !== undefined) bad(`${message.id} takes replyTo or replyToAnswer, not both`)
    for (const target of [message.replyTo, message.replyToAnswer]) if (target !== undefined && !seen.has(target)) bad(`${message.id} replies to a message that is not before it`)
    seen.add(message.id)
    last = message.atMs
  }
  return { description: scenario.description ?? 'A test helper that does what I ask.', messages: scenario.messages, sha256: sha256(raw) }
}

/** Takes sign-in values and home paths out of the bot's words. */
export function cleaner({ home, secrets = [], env = process.env }) {
  const values = [...secrets, ...Object.entries(env).filter(([name]) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(name)).map(([, value]) => value)]
  const paths = [[home, '<home>'], [realPath(home), '<home>'], [homedir(), '~'], [userInfo().homedir, '~']]
  return (text) => redactSecrets(paths.reduce((all, [path, name]) => all.split(path).join(name), String(text ?? '')), values)
}

// --- the service --------------------------------------------------------------------------------------------

/** What this speaks to a checkout's service with, and its window's own reading of a reply as it is written. */
export const loadApi = (repo) => loadLocalMmsClient(repo, "export { liveReplyText } from './src/renderer/stores/botLiveReplies'")

/** A connection bound to the home's first active profile, speaking the personal bot methods. */
export async function connect(home, api) {
  const owner = api.readOwnerRecord(home)
  if (!owner?.endpoint) throw new Error('the service has not said where it listens')
  const client = new api.LocalMmsClient({
    homeDir: home, endpoint: owner.endpoint, ownerToken: owner.token, clientBuild: 'bot-concurrency',
    requestedCapabilities: [api.PROFILES_V1_CAPABILITY, api.BOTS_PERSONAL_V2_CAPABILITY]
  })
  try {
    await client.connect()
    const profile = (await client.request('profiles.list')).profiles.find((entry) => entry.status === 'active')
    if (!profile) throw new Error('the home has no active profile')
    await client.request('profiles.bind', { profile: profile.id })
    await client.subscribe()
    return { request: client.request.bind(client), onEvent: client.onEvent.bind(client), liveReplyText: api.liveReplyText, profileDir: join(home, 'profiles', profile.id), token: owner.token, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}

function ownerAlive(home, api) {
  const pid = api.readOwnerRecord(home)?.pid
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Mousse's own variables of the shell that runs this (a home, a token, a thread) never reach the measured service. */
export function serviceEnv(home, env = process.env) {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('MOUSSE_') && name !== 'ELECTRON_RUN_AS_NODE'))
  return { ...kept, MOUSSE_HOME: home, MOUSSE_ELECTRON_USER_DATA: join(home, 'electron-user-data'), MOUSSE_BROWSER_ROOT: join(home, 'browser'), MOUSSE_ARTIFACT_ROOT: join(home, 'artifacts') }
}

async function startService({ home, repo, api }) {
  const cli = join(repo, 'out', 'cli', 'index.js')
  if (ownerAlive(home, api)) throw new Error('a service already runs on that home: stop it first, so that the build measured is the one named')
  if (!existsSync(cli)) throw new Error('that checkout has no CLI build: run with --build')
  const electron = createRequire(join(repo, 'package.json'))('electron')
  const run = { cwd: repo, env: serviceEnv(home), windowsHide: true }
  const out = openSync(join(home, 'bot-concurrency-service.log'), 'a', 0o600)
  const child = spawn(electron, [cli, 'service', 'run'], { ...run, detached: true, stdio: ['ignore', out, out] })
  closeSync(out)
  let ended
  child.once('error', (error) => { ended = error.message })
  child.once('exit', (code) => { ended ??= `exit code ${code}` })
  child.unref()
  const stop = async () => {
    spawnSync(electron, [cli, 'service', 'stop'], { ...run, stdio: 'ignore', timeout: 60_000 })
    for (const until = Date.now() + 10_000; ended === undefined && Date.now() < until;) await sleep(100)
    if (ended === undefined) child.kill()
  }
  const until = Date.now() + 120_000
  for (;;) {
    try {
      return { client: await connect(home, api), stop }
    } catch (error) {
      if (ended === undefined && Date.now() < until) { await sleep(500); continue }
      await stop()
      throw new Error(`the service did not start (${ended ?? error.message}); its log is bot-concurrency-service.log in the home`)
    }
  }
}

/** A bot on the picked model, once it has said hello. */
export async function makeBot(client, { instance, model, effort, description, localModel }) {
  if (localModel) {
    const { hostname, protocol } = new URL(localModel)
    if (protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) throw new Error('--local-model takes a server on this computer')
    const connected = await client.request('providers.local.connect', { address: localModel, allowCleartext: true })
    if (!connected.ok) throw new Error('the local model server did not connect')
    await client.request('providers.instances.add', { driver: 'pi', config: { provider: 'local-ollama' } })
    const { tools } = await client.request('providers.local.checkTools', { providerId: 'local-ollama', modelId: model })
    if (tools !== 'passed') throw new Error('the local model did not pass the tool check')
  } else if (!instance.includes(':')) await client.request('providers.instances.add', { driver: instance })
  // A new home has no provider entries, and one just added takes a moment to list its models, and longer their efforts.
  const offered = async () => (await client.request('bots.model.choices')).providers.some((entry) => entry.instanceId === instance && entry.models.some((one) => one.id === model && (!effort || one.efforts?.includes(effort))))
  for (const until = Date.now() + 100_000; !(await offered()) && Date.now() < until;) await sleep(500)
  const { bot } = await client.request('bots.create', {
    look: { colour: 'blue', accessory: 'none' }, name: 'Comparison', description,
    clientRequestId: `bot-concurrency-${Date.now()}`, slots: { talk: { instanceId: instance, model, ...(effort ? { effort } : {}) }, work: null }
  })
  for (const until = Date.now() + 120_000; ;) {
    const { messages } = await client.request('bots.chat.list', { botId: bot.id, limit: 10 })
    if (messages.some((message) => message.author === 'bot') && !busy((await client.request('bots.get', { botId: bot.id })).summary)) return bot.id
    if (Date.now() > until) throw new Error('the new bot did not say hello within 2 minutes')
    await sleep(500)
  }
}

/** Whether anything of the bot runs. Work that waits for its owner or for a time does not. */
const busy = (bot) => Boolean(bot.chat || bot.botMessageChat || bot.watchers?.length ||
  (bot.work ?? []).some((item) => ['running', 'queued', 'waiting_for_internet'].includes(item.status)) ||
  (bot.threads ?? []).some((thread) => ['running', 'queued', 'subagents'].includes(thread.status)))

// --- the run ------------------------------------------------------------------------------------------------

/**
 * Sends every message at its time and watches the chat until all is answered and quiet. A send waits for an answer only
 * with `replyToAnswer`, and for another send only when it replies to that one. `receipts` reads the service's records
 * (`receiptsOf`). Times are wall clock (ms), as the service's own records are; a `tick` is `performance.now()` here, for
 * what is timed from a send to what the owner sees.
 */
export async function drive(client, botId, messages, { timeoutMs = 900_000, pollMs = 250, quietMs = 3000, unansweredMs = 30_000, idleWatchMs = 0, receipts } = {}) {
  /** When each chat row was first seen here, by its id, with the row as last read. */
  const rows = new Map()
  /** The tick each chat row first came here, by its id. */
  const ticks = new Map()
  const tickOf = (id) => ticks.get(id) ?? ticks.set(id, performance.now()).get(id)
  /** The words a window is sent while a turn writes them, by message: the tick the first showed, and the text as last sent. */
  const live = new Map()
  const initial = await client.request('bots.chat.list', { botId, limit: 100 })
  const before = new Set(initial.messages.map((message) => message.id))
  const alreadyOpen = new Set(initial.open?.map((message) => message.id))
  const unsubscribe = client.onEvent(({ type, threadId, data }) => {
    if (type === 'bots.message' && data.botId === botId) tickOf(data.message.id)
    if (type !== 'thread.message' && type !== 'thread.message-updated') return
    const { id, role, kind, hidden, timestamp, content } = data.message
    if (role !== 'assistant' || hidden || (kind !== undefined && kind !== 'message')) return
    const text = client.liveReplyText(content)
    if (text || live.has(id)) live.set(id, { threadId, timestamp, tick: live.get(id)?.tick ?? performance.now(), text })
  })
  const startedAt = Date.now()
  const until = startedAt + timeoutMs
  const saved = new Map()
  let nextSubmission = 0
  /** The sends that wait for an answer of the bot's, until `settle` finds it or says why there is none. */
  const waiting = new Set()
  const answerTo = (send, id) => new Promise((found, fail) => {
    waiting.add({ send, to: sends.find((entry) => entry.send.id === id).send, found, fail, settledAt: null })
  })
  const sends = messages.map((message, index) => {
    const send = { ...message, submittedAt: null, submittedTick: null, ackedAt: null, serverId: null, error: null }
    const done = (async () => {
      await sleep(Math.max(0, Math.min(until, startedAt + message.atMs) - Date.now()))
      const target = message.replyTo === undefined ? undefined : await saved.get(message.replyTo)
      if (message.replyTo !== undefined && !target) throw new Error('the message it replies to was not saved')
      const inTime = () => { if (Date.now() >= until || message.atMs >= timeoutMs) throw new Error('send timed out') }
      if (message.replyToAnswer !== undefined) {
        if (!await saved.get(message.replyToAnswer)) throw new Error('the message whose answer it waits for was not saved')
        inTime()
        send.target = await answerTo(send, message.replyToAnswer)
      }
      inTime()
      const replyTo = send.target?.replyId ?? target
      send.submission = nextSubmission++
      send.submittedAt = Date.now()
      send.submittedTick = performance.now()
      const { message: row } = await client.request('bots.chat.send', { botId, text: message.text, clientRequestId: `bot-concurrency-${startedAt}-${index}`, ...(replyTo ? { replyTo } : {}), ...(message.spoken ? { spoken: true } : {}) })
      send.ackedAt = Date.now()
      send.serverId = row.id
      if (replyTo && row.replyTo?.id !== replyTo) throw new Error(`the service saved it without its link to the ${send.target ? 'answer' : 'message'}`)
      return row.id
    })().catch((error) => { send.error = error.message; return undefined })
    saved.set(message.id, done)
    return { send, done }
  })
  const allSent = { yes: false }
  void Promise.all(sends.map((entry) => entry.done)).then(() => { allSent.yes = true })

  let idleSince
  /** Gives each waiting send its answer, or says why it has none. One left waiting at the deadline is never sent. */
  const settle = (summary, now) => {
    if (!waiting.size) return
    const end = (one, done) => { waiting.delete(one); done() }
    // Set here as well: the run can end before the send's own promise says it.
    const drop = (one, why) => end(one, () => { one.send.error = why; one.fail(new Error(why)) })
    if (now >= until) {
      for (const one of [...waiting]) drop(one, `no answer to ${one.to.id} before the deadline${one.why ? `: ${one.why}` : ''}`)
      return
    }
    if (!summary) return
    idleSince = busy(summary) ? undefined : idleSince ?? now
    // A message still to come at its own time can set the bot going again.
    const toCome = sends.some(({ send }) => send.submittedAt === null && send.error === null && ![...waiting].some((one) => one.send === send))
    const known = receipts?.()
    for (const one of [...waiting]) {
      const answer = known ? answerOf(one.to, rows, known) : { why: 'the records of this build cannot be read', ambiguous: true }
      if (answer.row) {
        end(one, () => one.found({ replyId: answer.row.id, kind: answer.row.kind, turn: answer.row.activationId ?? null, link: answer.link, foundAt: now }))
        continue
      }
      one.why = answer.why
      one.settledAt = answer.settled ? one.settledAt ?? now : null
      const over = (since) => since !== null && since !== undefined && now - since >= unansweredMs
      if (answer.ambiguous) drop(one, `which reply answers ${one.to.id} is not clear: ${answer.why}`)
      else if (over(one.settledAt) || (!toCome && over(idleSince))) drop(one, `no answer to ${one.to.id}: ${answer.why}`)
    }
  }

  let polledAt = Date.now()
  let maxPollGapMs = 0
  let failedPolls = 0
  let quietSince
  let outcome
  let waitsOnOwner = 0
  let newQuestion = false
  const poll = async () => {
    try {
      const [{ messages: list, open = [] }, { summary }] = await Promise.all([client.request('bots.chat.list', { botId, limit: 100 }), client.request('bots.get', { botId })])
      const now = Date.now()
      maxPollGapMs = Math.max(maxPollGapMs, now - polledAt)
      polledAt = now
      for (const row of list) if (!before.has(row.id)) rows.set(row.id, { row, seenAt: rows.get(row.id)?.seenAt ?? now, tick: tickOf(row.id) })
      waitsOnOwner = open.length
      newQuestion = open.some((message) => !alreadyOpen.has(message.id))
      // Older services show permission waits as running. Only discount the exact work still held at its card.
      if (receipts && open.some((card) => summary.work?.some((item) => item.status === 'running' && card.activationId === item.id))) {
        const held = new Set(receipts().activations.filter((one) => one.held && open.some((card) => card.activationId === one.id)).map((one) => one.id))
        return { ...summary, work: summary.work.filter((item) => item.status !== 'running' || !held.has(item.id)) }
      }
      return summary
    } catch {
      failedPolls += 1
      return undefined
    }
  }
  while (!outcome) {
    const sentBefore = allSent.yes
    const summary = await poll()
    const now = Date.now()
    settle(summary, now)
    if (summary && sentBefore && !busy(summary)) quietSince ??= now
    else if (summary) quietSince = undefined
    const quiet = quietSince === undefined ? 0 : now - quietSince
    const unanswered = sends.some(({ send }) => send.error || !answersTo(send, rows).length)
    if (quiet >= quietMs && newQuestion) outcome = 'waiting_on_owner'
    else if (quiet >= quietMs && !unanswered) outcome = 'answered'
    else if (quiet >= unansweredMs || (quiet >= quietMs && sends.every(({ send }) => send.error || answersTo(send, rows).length))) outcome = 'quiet_with_unanswered'
    else if (now >= until) outcome = 'timed_out'
    else await sleep(pollMs)
  }
  for (const { send } of sends) if (send.submittedAt === null) send.error ??= 'send timed out'
  const endedAt = Date.now()
  if (outcome !== 'timed_out' && idleWatchMs) for (const idleUntil = endedAt + idleWatchMs; Date.now() < idleUntil;) {
    await sleep(Math.min(1000, Math.max(0, idleUntil - Date.now())))
    await poll()
  }
  unsubscribe()
  return { sends: sends.map((entry) => entry.send), rows, live, startedAt, endedAt, outcome, waitsOnOwner, maxPollGapMs, failedPolls, idleWatchedMs: outcome !== 'timed_out' && idleWatchMs ? Date.now() - endedAt : null }
}

/** The bot's rows that answer `send`: they quote it, or come from the turn that took it. */
function answersTo(send, rows) {
  const turn = rows.get(send.serverId)?.row.activationId
  return [...rows.values()].filter(({ row, seenAt }) => row.author === 'bot' && givesAnswer(row) && !asksOwner(row) &&
    send.submittedAt !== null && (time(row.at) ?? seenAt) >= send.submittedAt &&
    send.serverId !== null && (row.replyTo?.id === send.serverId || (turn !== undefined && row.activationId === turn)))
}

const ENDED = new Set(['done', 'failed', 'cancelled'])
const object = (text) => { try { return JSON.parse(text) ?? {} } catch { return {} } }

/** What the service recorded of the bot's turns, the work and threads they started, and for which message. */
export function receiptsOf(profileDir, botId) {
  const bots = reader(join(profileDir, 'bots', 'bots.db'), [])
  try {
    const messageOf = new Map(bots.rows('bot_owner_asks', 'bot_id = ?', botId).map((ask) => [ask.ask_id, ask.message_id]))
    return {
      activations: bots.rows('bot_activations', 'bot_id = ?', botId).map((row) => {
        const { kind, from, replyTo } = object(row.trigger_json)
        return { id: row.id, ended: ENDED.has(row.status), held: row.status === 'waiting_grant', key: row.idempotency_key, ...(kind === 'work' ? { from, replyTo } : {}), work: kind === 'work' }
      }),
      launches: bots.rows('bot_owner_ask_launches', 'bot_id = ?', botId).map((row) => ({ message: messageOf.get(row.ask_id), kind: row.kind, state: row.state, work: row.work_id })),
      jobs: bots.rows('bot_jobs', 'bot_id = ?', botId).map((row) => ({ id: row.id, message: messageOf.get(row.owner_ask_id), from: row.activation_id, ended: row.ended_at !== null }))
    }
  } finally {
    bots.close()
  }
}

/** Words or files the bot gave, and nothing that asks its owner: a reply to a question would answer it. */
const givesAnswer = (row) => ['text', 'run_report'].includes(row.kind) && !row.systemLine &&
  Boolean(row.text?.trim() || row.attachments?.length || row.applets?.length || row.cards?.length)
const asksOwner = (row) => Boolean(row.question || row.questions?.length || row.ask || row.action || row.browserAsk)

/**
 * The one row that answers `send`, by its quote and the receipts: `{ row, link }`. Else `{ why }`, with `ambiguous` when
 * waiting cannot make it clear and `settled` when all that could answer it has ended.
 */
export function answerOf(send, rows, { activations, launches, jobs }) {
  const all = [...rows.values()]
  const turn = rows.get(send.serverId)?.row.activationId
  const own = activations.find((one) => one.id === turn)
  if (!own?.ended) return { why: 'its turn has not ended' }
  const shared = all.some(({ row }) => row.author === 'owner' && row.id !== send.serverId && row.activationId === turn)
  // Check both directions before letting a quote stand alone. A different job may have quoted this message.
  const conflict = { ambiguous: true, why: 'the work records and reply links conflict' }
  const work = []
  for (const one of activations.filter((entry) => entry.work)) {
    const owners = launches.filter((launch) => launch.work === one.id).map((launch) => launch.message)
    const messages = [one.replyTo, ...owners].filter(Boolean)
    if (messages.includes(send.serverId) && messages.some((id) => id !== send.serverId)) return conflict
    work.push({ ...one, message: messages[0] })
  }
  // Unnamed work belongs to this message only when it had the turn to itself.
  const started = [...work, ...jobs].filter((one) => one.message === send.serverId || (one.message === undefined && one.from === turn))
  if (shared && started.some((one) => one.message === undefined)) return { ambiguous: true, why: 'its turn took other messages too, and started work that names none of them' }
  const pending = launches.some((one) => one.message === send.serverId && (['reserved', 'uncertain'].includes(one.state) ||
    (one.state === 'launched' && (one.kind === 'work' ? !started.some((work) => work.id === one.work) : !jobs.some((job) => job.message === send.serverId)))))
  // A thread's result is told by a turn of its notice.
  const sources = new Map(work.map((one) => [one.id, one]))
  for (const one of activations) {
    const job = jobs.find((job) => one.key?.startsWith(`job:${job.id}:`))
    if (job) sources.set(one.id, job)
  }
  const tellsResult = (id) => started.includes(sources.get(id))
  if (pending || started.some((one) => !one.ended) || activations.some((one) => tellsResult(one.id) && !one.ended)) return { why: 'the work it started has not ended' }

  const linked = []
  for (const { row, seenAt } of all) {
    if (row.author !== 'bot' || (time(row.at) ?? seenAt) < send.submittedAt) continue
    const quoted = row.replyTo?.id === send.serverId
    if (sources.has(row.activationId)) {
      const ours = tellsResult(row.activationId)
      if (row.replyTo && quoted !== ours && givesAnswer(row)) return conflict
      if (ours) linked.push({ row, link: 'work' })
      continue
    }
    if (quoted && (row.kind === 'run_report' || activations.some((one) => one.id === row.activationId && one.key?.startsWith('job:')))) {
      return { ambiguous: true, why: 'the records for the quoted result are missing' }
    }
    // Only a result from that work counts once there was a hand-off.
    if (started.length) continue
    if (quoted) linked.push({ row, link: 'quote' })
    else if (row.activationId === turn && !row.replyTo && !shared) linked.push({ row, link: 'turn' })
  }
  const answers = linked.filter(({ row }) => givesAnswer(row) && !asksOwner(row))
  if (answers.length === 1) return answers[0]
  if (answers.length) return { ambiguous: true, why: `${answers.length} replies answer it` }
  if (linked.some(({ row }) => asksOwner(row))) return { settled: true, why: 'the bot asked something, and this script never answers' }
  if (linked.length) return { settled: true, why: 'the bot gave only a status or an error' }
  return { settled: true, why: shared ? 'its turn took other messages too, and no reply quotes this one' : 'the bot said nothing to it' }
}

// --- what it measured ---------------------------------------------------------------------------------------

/** Reads one of the service's databases; a table or column that build does not have is noted, never a zero. */
function reader(file, missing) {
  const db = existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : undefined
  let incomplete = !db
  if (!db) missing.push({ metric: basename(file), why: 'this build wrote no such database' })
  else db.exec('PRAGMA busy_timeout = 5000')
  return {
    get incomplete() { return incomplete },
    rows(table, where = '1', ...values) {
      if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'").get(table)) {
        incomplete = true
        if (db && !missing.some((entry) => entry.metric === table)) missing.push({ metric: table, why: 'this build has no such table' })
        return []
      }
      return db.prepare(`SELECT * FROM "${table}" WHERE ${where}`).all(...values)
    },
    close: () => db?.close()
  }
}

/** The most `spans` running at once, how long two or more ran together, and which pairs did. A span that only touches another does not overlap it. */
export function overlaps(spans) {
  const closed = spans.filter((span) => span.startedAt !== null && span.endedAt !== null && span.endedAt > span.startedAt)
  const edges = closed.flatMap((span) => [[span.startedAt, 1], [span.endedAt, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let running = 0
  let max = 0
  let togetherMs = 0
  edges.forEach(([at, step], index) => {
    if (running > 1) togetherMs += at - edges[index - 1][0]
    running += step
    max = Math.max(max, running)
  })
  const pairs = closed.flatMap((a, index) => closed.slice(index + 1).flatMap((b) => {
    const ms = Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt)
    return ms > 0 ? [{ between: [a.id, b.id], ms }] : []
  }))
  return { max, togetherMs, pairs, notCounted: spans.length - closed.length }
}

const time = (value) => (typeof value === 'number' ? value : value ? Date.parse(value) : null)
const median = (values) => {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return !sorted.length ? null : sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** The value nine in ten are at or below: the largest of fewer than ten. */
const p90 = (values) => {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null
}

/**
 * What the owner saw of `turn`, the chat turn that took `send`: its first words, and when its reply was posted. A streamed
 * row does not name its turn; the service's own clock puts it in one of the turn's runs (`spans`).
 */
function wordsOf(send, turn, { rows, live }, spans) {
  const byTick = (a, b) => a.tick - b.tick
  const own = spans.filter((span) => span.kind === 'chat' && span.activationId === turn)
  const streamed = [...live.values()].filter((words) => own.some((span) => span.threadId === words.threadId &&
    span.startedAt <= time(words.timestamp) && time(words.timestamp) <= (span.endedAt ?? Infinity)))
  const posted = answersTo(send, rows).filter(({ row }) => row.activationId === turn).map(({ row, tick }) => ({ tick, text: row.text ?? '' })).sort(byTick)
  const [first] = [...streamed, ...posted].filter(({ tick, text }) => text.trim() && tick >= send.submittedTick).sort(byTick)
  const after = (words) => (words ? Math.round(words.tick - send.submittedTick) : null)
  return { firstWordMs: after(first), firstWords: first?.text.trim() ?? null, lastWordMs: after(posted.at(-1)) }
}

/** Every span of work of the bot since `since`: its own turns, its work's subagents, and the runs of threads it handed work to. */
function spansOf(bots, runs, botId, since) {
  const activations = new Map(bots.rows('bot_activations', 'bot_id = ?', botId).map((row) => [row.id, row]))
  const usage = new Map(bots.rows('bot_turn_usage', 'bot_id = ?', botId).map((row) => [`${row.activation_id}#${row.dispatch_n}`, row]))
  const run = (id) => (id ? runs.rows('runs', 'run_id = ?', id)[0] : undefined)
  const spans = [...activations.values()].flatMap((activation) => bots.rows('bot_dispatches', 'activation_id = ? ORDER BY n', activation.id).map((dispatch) => {
    const turn = usage.get(`${activation.id}#${dispatch.n}`)
    const own = run(dispatch.run_id)
    const worker = activation.provenance === 'work' && dispatch.n === 1 ? {
      requestedWorker: JSON.parse(activation.trigger_json).worker ?? null,
      continuedFrom: JSON.parse(dispatch.prompt_json).continuedFrom ?? null
    } : {}
    return {
      ...worker,
      kind: activation.lane === 'chat' ? 'chat' : 'work', id: `${activation.id}#${dispatch.n}`, activationId: activation.id, threadId: dispatch.thread_id, runId: dispatch.run_id,
      startedBy: activation.provenance ?? turn?.started_by ?? null, status: own?.status ?? activation.status,
      startedAt: time(own?.started_at) ?? time(dispatch.started_at) ?? time(turn?.started_at), endedAt: time(own?.completed_at) ?? time(dispatch.exit_at) ?? time(dispatch.ended_at), usage: turn
    }
  }))
  const add = (kind, row, activationId) => spans.push({ kind, id: row.run_id, activationId, threadId: row.thread_id, runId: row.run_id, startedBy: row.source, status: row.status, startedAt: time(row.started_at), endedAt: time(row.completed_at) })
  const missingChildren = new Set()
  for (const { id } of activations.values()) for (const child of bots.rows('bot_subagent_runs', 'activation_id = ?', id)) {
    const own = run(child.child_run_id)
    if (own?.started_at != null) add('subagent', own, id)
    else if ([child.reserved_at, child.started_at, child.charged_at].some((at) => time(at) >= since)) missingChildren.add(id)
  }
  const jobs = bots.rows('bot_jobs', 'bot_id = ?', botId)
  // Whose work a run of a thread is: its launch, its job's binding or the notice of its end names it, or the run it goes on from.
  const starter = new Map()
  const names = (runId, activationId) => {
    if (!runId || !activationId) return
    // Two different activations can point at a shared run. Neither owns it exclusively.
    starter.set(runId, starter.has(runId) && starter.get(runId) !== activationId ? null : activationId)
  }
  for (const launch of bots.rows('bot_owner_ask_launches', 'bot_id = ?', botId)) names(launch.run_id, launch.activation_id)
  const bindings = bots.rows('bot_memory_state', "bot_id = ? AND key GLOB 'job-binding:*'", botId)
  for (const job of jobs) {
    for (const row of bindings) if (row.key.startsWith(`job-binding:${job.id}:`)) {
      const binding = object(row.value)
      if (binding.v === 1) names(binding.run, job.activation_id)
    }
    for (const one of activations.values()) if (one.idempotency_key.startsWith(`job:${job.id}:`)) names(object(one.trigger_json).issued?.run, job.activation_id)
  }
  const starterOf = (row) => {
    const seen = new Set()
    while (row && !seen.has(row.run_id)) {
      if (starter.has(row.run_id)) return starter.get(row.run_id)
      seen.add(row.run_id)
      row = run(object(row.outcome).continuationOf)
    }
    return null
  }
  for (const threadId of new Set(jobs.map((job) => job.thread_id))) {
    for (const row of runs.rows('runs', 'thread_id = ?', threadId))
      if (!spans.some((span) => span.runId === row.run_id)) add('thread', row, starterOf(row))
  }
  const started = spans.filter((span) => span.startedAt !== null).sort((a, b) => a.startedAt - b.startedAt)
  return { activations, jobs, missingChildren, spans: started.filter((span) => span.startedAt >= since), before: started.filter((span) => span.startedAt < since) }
}

/** What each piece of the bot's work has counted and cost so far. Read it before a run: the service only keeps sums. */
export function spendOf(profileDir, botId) {
  const bots = reader(join(profileDir, 'bots', 'bots.db'), [])
  try {
    return sumsOf(bots, bots.rows('bot_activations', 'bot_id = ?', botId).map((row) => row.id))
  } finally {
    bots.close()
  }
}

function sumsOf(bots, ids) {
  return new Map(ids.map((id) => {
    const [counters] = bots.rows('bot_counters', 'activation_id = ?', id)
    const [spend] = bots.rows('bot_spend', 'activation_id = ?', id)
    return [id, { requests: counters?.requests ?? 0, toolCalls: counters?.tool_calls ?? 0, input: counters?.input_tokens ?? 0, output: counters?.output_tokens ?? 0, micros: spend?.committed_usd_micros ?? 0 }]
  }))
}

/**
 * What the scenario cost, from the sums the service keeps. Only work this scenario's messages led to counts, and only what
 * was added since it began. A price is taken as whole only when one turn made one report: the service adds up the reports
 * that had a price and does not say when one had none.
 */
function costOf({ bots, runs, botId, run, activations, jobs, spans, before, missingChildren, sums, spendBefore }) {
  const since = run.startedAt
  const gaps = []
  const partial = new Set()
  const gap = (why, lane) => { if (!gaps.includes(why)) gaps.push(why); if (lane) partial.add(lane) }
  const sent = new Set(run.sends.flatMap((send) => (send.serverId ? [send.serverId] : [])))
  const isNew = (row) => time(row.created_at) >= since

  // Which work is this scenario's. With a bot that did nothing before but say hello, all that started since is.
  const mine = new Set([...sent].flatMap((id) => run.rows.get(id)?.row.activationId ?? []))
  for (const note of bots.rows('bot_work_notes', 'bot_id = ?', botId)) if (sent.has(note.from_message)) mine.add(note.activation_id)
  for (const question of bots.rows('bot_questions', 'bot_id = ?', botId)) if (sent.has(question.answer_message)) mine.add(question.activation_id)
  const all = [...activations.values()]
  if (all.every((row) => isNew(row) || row.idempotency_key.startsWith('create:'))) for (const row of all) if (isNew(row)) mine.add(row.id)
  for (let size = -1; size !== mine.size;) {
    size = mine.size
    for (const row of all) {
      const { kind, from, replyTo } = object(row.trigger_json)
      const job = jobs.find((one) => row.idempotency_key.startsWith(`job:${one.id}:`))
      if ((kind === 'work' && (mine.has(from) || sent.has(replyTo))) || (job && mine.has(job.activation_id))) mine.add(row.id)
    }
  }

  const known = { chat: 0, run: 0 }
  const ran = { chat: false, run: false }
  let others = 0
  const ledger = bots.rows('bot_spend_reservations')
  for (const row of all) {
    if (mine.has(row.id) && row.status === 'waiting_grant') gap(`${row.id} is waiting for permission`, row.lane)
    if (missingChildren.has(row.id)) gap(`${row.id} has a subagent without a matching run start`, row.lane)
    const own = (list) => list.filter((span) => span.activationId === row.id && span.kind !== 'thread')
    const now = own(spans)
    const earlier = own(before).filter((span) => span.endedAt === null || span.endedAt > since)
    if (!now.length && !(mine.has(row.id) && earlier.length)) continue
    ran[row.lane] = true
    if (!mine.has(row.id)) { others += now.length; gap(`${row.id} ran, and nothing says it was for this scenario; its cost is left out`, row.lane); continue }
    const old = spendBefore?.get(row.id)
    if (!isNew(row) && !old) { gap(`${row.id} is older than the scenario, and what it had cost before is not known; its cost is left out`, row.lane); continue }
    if (earlier.length) gap(`${row.id} was running already when the scenario began`, row.lane)
    const micros = sums.get(row.id).micros - (old?.micros ?? 0)
    const reports = now.reduce((sum, span) => sum + Number(span.usage?.reports ?? 0), 0)
    const silent = now.filter((span) => !(span.usage?.reports > 0) && span.kind !== 'subagent').length
    if (now.some((span) => span.endedAt === null)) gap(`${row.id} still runs`, row.lane)
    if (ledger.some((held) => held.activation_id === row.id && (held.settled_at === null || time(held.settled_at) >= since))) {
      gap(`${row.id} was charged from amounts held for its spend limit, which can be more than it cost; its cost is left out`, row.lane)
      continue
    }
    known[row.lane] += micros
    if (silent) gap(`${silent} ${silent === 1 ? 'turn' : 'turns'} of ${row.id} reported no usage`, row.lane)
    if (now.some((span) => span.kind === 'subagent')) gap(`${row.id} had subagents, and the service does not say whether each was priced`, row.lane)
    if (reports && !micros) gap(`the model runtime gave no price for ${row.id}`, row.lane)
    else if (reports > 1) gap(`${row.id} reported usage ${reports} times, and the service does not say whether each had a price`, row.lane)
  }

  const launched = bots.rows('bot_owner_ask_launches', 'bot_id = ?', botId).some((launch) => launch.kind !== 'work' && !['refused', 'failed'].includes(launch.state) && isNew(launch))
  if (launched || jobs.some(isNew) || spans.some((span) => span.kind === 'thread')) gap('work went to threads, whose cost the bot does not keep')
  if (bots.rows('bot_activations', 'bot_id <> ?', botId).some(isNew)) gap('another bot ran')
  const journal = bots.rows('bot_journal', "bot_id = ? AND (source_key GLOB 'digest:*' OR kind = 'tool_call')", botId).filter((row) => time(row.at) >= since)
  const [pending] = bots.rows('bot_memory_state', "bot_id = ? AND key = 'chat_digest_pending'", botId)
  if (journal.some((row) => row.kind !== 'tool_call') || (pending && time(object(pending.value).at) >= since)) gap('older chat was summarised, and what that cost is not kept', 'chat')
  if (journal.some((row) => row.kind === 'tool_call' && `${row.text} ${row.json}`.includes('make_image'))) gap('a picture was made, and what that cost is not kept')
  if (!ran.chat && !ran.run) gap('no turn ran')
  if (run.outcome === 'timed_out') gap('the scenario timed out, so its work may not be over')
  if (run.outcome === 'waiting_on_owner') gap('the scenario is waiting for its owner')
  if (bots.incomplete || runs.incomplete) {
    gap('a database or table needed to check the cost is missing')
    partial.add('chat')
    partial.add('run')
  }

  const usd = (micros) => micros / 1e6
  const total = known.chat + known.run
  return { others, cost: {
    complete: !gaps.length, knownUsd: total ? usd(total) : null,
    chatUsd: ran.chat && !partial.has('chat') ? usd(known.chat) : null, workUsd: ran.run && !partial.has('run') ? usd(known.run) : null, gaps
  } }
}

function filesOf(folder) {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name)
    const bytes = readFileSync(path)
    return { path: relative(folder, path).split(sep).join('/'), bytes: bytes.length, sha256: sha256(bytes) }
  }).sort((a, b) => (a.path < b.path ? -1 : 1))
}

/**
 * The report of a run `drive` made, from what it saw and what the service recorded. Times are ms from the first send's slot.
 * `spendBefore`: `spendOf` from before the run, for a bot that had worked already.
 */
export function measure({ profileDir, botId, run, conditions, clean, filesBefore = [], spendBefore }) {
  const unavailable = [
    { metric: 'usefulAnswerMs', why: 'only a person can say which answer was useful; firstReplyMs is the first reply of any kind, a hand-off line included' },
    { metric: 'modelRequestOverlap', why: 'spans are whole runs as the service records them; when each provider request ran is not recorded' }
  ]
  const at = (ms) => (ms === null || ms === undefined ? null : Math.round(ms - run.startedAt))
  const bots = reader(join(profileDir, 'bots', 'bots.db'), unavailable)
  const runs = reader(join(profileDir, 'run', 'run.db'), unavailable)
  try {
    const { activations, jobs, spans, before, missingChildren } = spansOf(bots, runs, botId, run.startedAt)
    const asks = bots.rows('bot_owner_asks', 'bot_id = ?', botId)
    const launches = bots.rows('bot_owner_ask_launches', 'bot_id = ?', botId)
    const notes = bots.rows('bot_work_notes', 'bot_id = ?', botId)

    const answers = run.sends.map((send) => answersTo(send, run.rows).map((entry) => entry.seenAt).sort((a, b) => a - b))
    const messages = run.sends.map((send, index) => {
      const turn = run.rows.get(send.serverId)?.row.activationId ?? null
      const words = wordsOf(send, turn, run, [...before, ...spans])
      return {
        id: send.id, atMs: send.atMs, submittedMs: at(send.submittedAt), lateMs: send.submittedAt === null ? null : at(send.submittedAt) - Math.max(send.atMs, at(send.target?.foundAt) ?? 0),
        savedAfterMs: send.ackedAt === null ? null : send.ackedAt - send.submittedAt, error: send.error && clean(send.error),
        // How many earlier messages still had no reply when this one went out: 0 throughout means nothing was concurrent.
        unansweredBefore: send.submittedAt === null ? null : run.sends.filter((earlier, n) => earlier.submission < send.submission && !(answers[n][0] <= send.submittedAt)).length,
        firstReplyMs: answers[index].length ? answers[index][0] - send.submittedAt : null, lastReplyMs: answers[index].length ? answers[index].at(-1) - send.submittedAt : null,
        ...words, firstWords: words.firstWords && clean(words.firstWords).slice(0, 160),
        ...(send.replyToAnswer === undefined ? {} : { target: { answerTo: send.replyToAnswer, replyId: send.target?.replyId ?? null, kind: send.target?.kind ?? null, turn: send.target?.turn ?? null, link: send.target?.link ?? null, foundMs: at(send.target?.foundAt) } }),
        binding: {
          messageId: send.serverId, turn, sharesTurnWith: turn ? run.sends.filter((other) => other !== send && run.rows.get(other.serverId)?.row.activationId === turn).map((other) => other.id) : [],
          joinedRunningTurn: notes.some((note) => note.from_message === send.serverId),
          asks: asks.filter((ask) => ask.message_id === send.serverId).map((ask) => ({ ask: ask.ask_id, item: ask.item_id, launches: launches.filter((launch) => launch.ask_id === ask.ask_id).map((launch) => ({ attempt: launch.attempt, kind: launch.kind, state: launch.state, workId: launch.work_id, threadId: launch.thread_id, runId: launch.run_id })) }))
        }
      }
    })

    const [firstWords, lastWords] = ['firstWordMs', 'lastWordMs'].map((key) => messages.map((message) => message[key]))
    if (messages.some((message) => message.binding.sharesTurnWith.length)) unavailable.push({ metric: 'which message a shared turn answered', why: 'messages with sharesTurnWith got one turn, so a reply, and its first words, count for each of them; read the reply for a dropped request' })

    const turns = spans.filter((span) => span.kind === 'chat' || span.kind === 'work')
    const reported = turns.filter((span) => span.usage?.reports > 0)
    const total = (list, column) => (list.length ? list.reduce((sum, span) => sum + Number(span.usage[column]), 0) : null)
    const tokens = (list) => ({ turnsReported: list.length, input: total(list, 'input'), cacheRead: total(list, 'cache_read'), cacheWrite: total(list, 'cache_write'), output: total(list, 'output') })
    if (reported.length < turns.length) unavailable.push({ metric: 'usage', why: `${turns.length - reported.length} of ${turns.length} turns reported no tokens; the totals leave them out` })
    if (spans.some((span) => span.kind === 'subagent' || span.kind === 'thread')) unavailable.push({ metric: 'usage of subagents and handed-off threads', why: 'the bot keeps tokens per turn of its own only; perActivation also counts subagents' })
    const mine = [...new Set(turns.map((span) => span.activationId))]
    const sums = sumsOf(bots, activations.keys())
    const { cost, others } = costOf({ bots, runs, botId, run, activations, jobs, spans, before, missingChildren, sums, spendBefore })
    if (others) unavailable.push({ metric: 'tokens of this scenario alone', why: `${others} turns that nothing ties to this scenario are in the token totals` })
    if (!cost.complete) unavailable.push({ metric: 'usage.costUsd', why: cost.gaps.join('; ') })
    unavailable.push({ metric: 'cost of a chat summary that failed', why: 'the service keeps no record of one' })
    // Only what was added in this run; the service's sums go back to the start of each piece of work.
    const added = (id) => {
      const old = spendBefore?.get(id) ?? (time(activations.get(id).created_at) >= run.startedAt ? {} : undefined)
      const of = (key) => (old ? sums.get(id)[key] - (old[key] ?? 0) : null)
      return { activationId: id, requests: of('requests') || null, toolCalls: of('toolCalls'), input: of('input') || null, output: of('output') || null }
    }
    if (mine.some((id) => added(id).toolCalls === null)) unavailable.push({ metric: 'usage.perActivation', why: 'work older than the scenario has sums from before it, and those were not read when it began' })
    unavailable.push({ metric: 'compactions', why: 'a runtime that does not tell of a compaction looks the same as one that made none' })
    if (run.idleWatchedMs === null) unavailable.push({ metric: 'idle.turnsStarted', why: run.outcome === 'timed_out' ? 'work never went quiet' : 'not watched: give --idle-watch' })
    if (run.waitsOnOwner) unavailable.push({ metric: 'work behind a question', why: 'something waits for its owner, and this script never answers' })
    const idle = run.idleWatchedMs === null ? null : spans.filter((span) => span.startedAt > run.endedAt)
    const kept = new Map(filesBefore.map((file) => [file.path, file.sha256]))

    return {
      version: 1, conditions, outcome: run.outcome, waitsOnOwner: run.waitsOnOwner, durationMs: at(run.endedAt),
      timing: {
        medianFirstReplyMs: median(messages.map((message) => message.firstReplyMs)), medianFirstWordMs: median(firstWords), p90FirstWordMs: p90(firstWords), withoutFirstWord: firstWords.filter((ms) => ms === null).length,
        medianLastWordMs: median(lastWords), p90LastWordMs: p90(lastWords), maxPollGapMs: run.maxPollGapMs, failedPolls: run.failedPolls
      },
      concurrency: { ...overlaps(spans), maxUnansweredBefore: Math.max(...messages.map((message) => message.unansweredBefore ?? 0)) },
      messages,
      spans: spans.map(({ usage, startedAt, endedAt, ...span }) => ({
        ...span, startMs: at(startedAt), endMs: at(endedAt),
        usage: usage?.reports > 0 ? { model: usage.model, input: usage.input, cacheRead: usage.cache_read, cacheWrite: usage.cache_write, output: usage.output, lastPrompt: usage.last_prompt, freshContext: usage.fresh_context === 1, context: usage.context_gen, compactions: usage.compactions, tools: usage.tools, toolChars: usage.tools_chars, systemChars: usage.system_chars } : null
      })),
      usage: {
        chat: tokens(reported.filter((span) => span.kind === 'chat')), work: tokens(reported.filter((span) => span.kind === 'work')), costUsd: cost.complete ? cost.knownUsd : null, cost,
        perActivation: mine.map(added)
      },
      compactions: reported.length ? total(reported, 'compactions') : null,
      idle: { watchedMs: run.idleWatchedMs, turnsStarted: idle && idle.length, startedBy: idle && idle.map((span) => span.startedBy) },
      activations: mine.map((id) => activations.get(id)).map((row) => ({ id: row.id, lane: row.lane, startedBy: row.provenance ?? null, status: row.status, endReason: row.end_reason, threadId: row.thread_id })),
      jobs: jobs.map((job) => ({ id: job.id, threadId: job.thread_id, activationId: job.activation_id, ask: job.owner_ask_id ?? null, state: job.state })),
      replies: [...run.rows.values()].filter(({ row }) => row.author === 'bot').map(({ row, seenAt }) => ({ id: row.id, kind: row.kind, seenMs: at(seenAt), postedMs: at(time(row.at)), turn: row.activationId ?? null, replyTo: row.replyTo?.id ?? null, text: clean(row.text), files: (row.attachments ?? []).map((file) => clean(file.name)), error: row.error ? clean(row.error.text) : null })),
      files: filesOf(join(profileDir, 'bots', 'files', botId)).filter((file) => kept.get(file.path) !== file.sha256).map((file) => ({ ...file, path: clean(file.path) })),
      unavailable
    }
  } finally {
    bots.close()
    runs.close()
  }
}

// --- the command --------------------------------------------------------------------------------------------

function commitOf(repo) {
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
  const status = git('status', '--porcelain')
  return { commit: git('rev-parse', 'HEAD').stdout?.trim() || null, dirty: status.status === 0 ? status.stdout.trim() !== '' : null }
}

async function main() {
  let setup
  try {
    const { values } = parseArgs({ options: {
      home: { type: 'string' }, scenario: { type: 'string' }, repo: { type: 'string', default: HERE }, build: { type: 'boolean' }, model: { type: 'string', default: 'haiku' }, instance: { type: 'string' },
      effort: { type: 'string' }, 'local-model': { type: 'string' }, bot: { type: 'string' }, timeout: { type: 'string', default: '900' }, 'idle-watch': { type: 'string', default: '0' }, out: { type: 'string' }, 'keep-running': { type: 'boolean' }, help: { type: 'boolean' }
    } })
    if (values.help || !values.home || !values.scenario) throw new Error('usage: node scripts/bot-concurrency.mjs --home <throwaway home> --scenario <file.json> [...]; the options are at the top of the script')
    const seconds = (name) => { const value = Number(values[name]); if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} takes seconds`); return value * 1000 }
    const scenario = readScenario(readFileSync(values.scenario, 'utf8'))
    const limits = { timeoutMs: seconds('timeout'), idleWatchMs: seconds('idle-watch') }
    setup = { values, scenario, limits, repo: resolve(values.repo), home: claimHome(values.home, values.repo) }
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }
  const { values, scenario, limits, repo, home } = setup
  const instance = values.instance ?? (values['local-model'] ? 'pi:local-ollama' : 'claude')
  if (values.build) {
    const built = spawnSync(process.execPath, ['--input-type=module', '-e', `import { buildCli } from ${JSON.stringify(pathToFileURL(join(repo, 'scripts', 'build-cli.mjs')).href)}; await buildCli({ watch: false })`], { cwd: repo, stdio: ['ignore', 2, 2] })
    if (built.status !== 0) process.exit(1)
  }
  let clean = cleaner({ home })
  let service
  // The service is its own process group, so Ctrl+C here would leave it running.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => void Promise.resolve(service?.stop()).finally(() => process.exit(code)))
  try {
    // The client is the measured checkout's own, so an older service is spoken to as it expects.
    service = await startService({ home, repo, api: await loadApi(repo) })
    const { client } = service
    clean = cleaner({ home, secrets: [client.token] })
    const botId = values.bot ?? await makeBot(client, { instance, model: values.model, effort: values.effort, description: scenario.description, localModel: values['local-model'] })
    const { slots } = await client.request('bots.model.get', { botId })
    const conditions = { ...commitOf(repo), scenario: scenario.sha256, instance: slots.talk?.instanceId ?? null, model: slots.talk?.model ?? null, effort: slots.talk?.effort ?? null, workModel: slots.work?.model ?? null, continuedBot: Boolean(values.bot), platform: process.platform }
    const filesBefore = filesOf(join(client.profileDir, 'bots', 'files', botId))
    const spendBefore = spendOf(client.profileDir, botId)
    console.error(`bot ${botId}: sending ${scenario.messages.length} messages`)
    const run = await drive(client, botId, scenario.messages, { ...limits, receipts: () => receiptsOf(client.profileDir, botId) })
    const report = { ...measure({ profileDir: client.profileDir, botId, run, conditions, clean, filesBefore, spendBefore }), botId }
    const text = `${JSON.stringify(report, null, 2)}\n`
    if (values.out) writeFileSync(values.out, text, { mode: 0o600 })
    else process.stdout.write(text)
    const { timing } = report
    const words = `first word median ${timing.medianFirstWordMs ?? '-'} ms and p90 ${timing.p90FirstWordMs ?? '-'} ms (${timing.withoutFirstWord} of ${report.messages.length} without), reply posted median ${timing.medianLastWordMs ?? '-'} ms and p90 ${timing.p90LastWordMs ?? '-'} ms`
    console.error(`${report.outcome}: ${report.concurrency.max} runs at once at most, ${report.concurrency.maxUnansweredBefore} earlier messages unanswered at a send, median first reply ${timing.medianFirstReplyMs ?? '-'} ms, ${words}, cost ${report.usage.costUsd === null ? 'not measured in full' : `$${report.usage.costUsd}`}; ${report.unavailable.length} notes on what is not measured`)
    process.exitCode = report.outcome === 'answered' ? 0 : 1
  } catch (error) {
    console.error(clean(error.message))
    process.exitCode = 1
  } finally {
    await service?.client.close()
    if (service && !values['keep-running']) await service.stop()
  }
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) await main()
