#!/usr/bin/env node
/**
 * Send a personal bot timed messages without waiting for its answers, in a throwaway Mousse home, and measure what ran at
 * the same time. For "Release evidence" in docs/plans/bot-persistent-workers.md; `bot-e2e.mjs` is for one turn at a time.
 *
 *   node scripts/bot-concurrency.mjs --home <throwaway home> --scenario <file.json> [--repo <checkout>] [--build]
 *        [--model haiku] [--instance claude] [--effort <level>] [--local-model http://127.0.0.1:<port>] [--bot <id> [--worker-pilot]]
 *        [--timeout 900] [--idle-watch 0] [--out report.json] [--keep-running]
 *
 * The scenario. Every message is invented: no real people, accounts or data. `"synthetic": true` says so.
 *
 *   { "synthetic": true, "description": "What the bot is for (optional)", "messages": [
 *     { "id": "flights", "atMs": 0,   "text": "Compare three made-up fares ..." },
 *     { "id": "hotel",   "atMs": 400, "text": "Also draft a note to the hotel ...", "replyTo": "flights" } ] }
 *
 * `atMs` counts from the first send. `replyTo` names an earlier message, and waits for that one to be saved (never for an
 * answer). `lateMs` in the report is how far a send slipped.
 *
 * A baseline. Run the same scenario, model, effort and instance on another checkout with a home of its own, then compare
 * the two reports. `conditions` must match apart from `commit` and `dirty`:
 *
 *   node scripts/bot-concurrency.mjs --home /tmp/pilot/new  --scenario s.json --build --out /tmp/pilot/new.json
 *   node scripts/bot-concurrency.mjs --home /tmp/pilot/base --scenario s.json --build --out /tmp/pilot/base.json --repo <master checkout>
 *
 * - It spends real tokens on `--instance`'s own sign-in, except with `--local-model`: a model server on this computer that
 *   answers as Ollama does (`XDEV_MODEL_PORT=<port> node scripts/xdev-e2e/fake-model.mjs` is a free one for a rehearsal).
 * - The home is new, empty, or one this script made for the same checkout (`--bot` goes on with a bot there, for a second
 *   scenario after a restart). Any other folder is refused, and so are the real `~/.mousse`, what is in it and `$MOUSSE_HOME`.
 * - With --worker-pilot, give the id of a bot already created in this home. A temporary CLI enables private worker
 *   reuse for that bot alone. The work spans name the requested and actual worker, even when admission fell back.
 * - The service is started for the run and stopped after it, unless `--keep-running`. The home stays; delete it yourself.
 * - `--idle-watch <seconds>` watches after everything ended and counts the turns that start then, with no new message.
 * - The report has the bot's words and file names, with sign-in values and home paths taken out. Prompts, file contents and
 *   the service's credentials are never copied into it, but the bot can quote what it was told: read it before sharing.
 * - `unavailable` names what was not measured, or only in part. A value that is missing is `null`, never 0.
 *
 * Exit code: 0 when every message was answered and all work ended, 1 when not (the report is still written), 2 for a
 * refused home or bad arguments.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
    const unknown = Object.keys(message).find((key) => !['id', 'atMs', 'text', 'replyTo'].includes(key))
    if (unknown) bad(`unknown field "${unknown}"`)
    if (typeof message.id !== 'string' || !message.id || seen.has(message.id)) bad('each message needs an id of its own')
    if (typeof message.text !== 'string' || !message.text.trim()) bad(`${message.id} needs text`)
    if (!Number.isFinite(message.atMs) || message.atMs < last) bad(`${message.id} needs atMs, in order from 0`)
    if (message.replyTo !== undefined && !seen.has(message.replyTo)) bad(`${message.id} replies to a message that is not before it`)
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
    return { request: client.request.bind(client), profileDir: join(home, 'profiles', profile.id), token: owner.token, close: () => client.close() }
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

/** Build beside the normal CLI so it can use the same worker binaries. Never replace the normal service. */
async function buildPilot(repo, home, botId, outfile) {
  const profiles = readdirSync(join(home, 'profiles'), { withFileTypes: true }).filter(entry => entry.isDirectory())
  if (profiles.length !== 1) throw new Error('--worker-pilot requires one disposable profile')
  const profile = join(home, 'profiles', profiles[0].name)
  if (realPath(profile) !== profile) throw new Error('the disposable profile must be inside the test home')
  const { getCliBuildOptions } = await import(pathToFileURL(join(repo, 'scripts', 'build-cli.mjs')).href)
  const options = getCliBuildOptions(repo)
  const { build } = createRequire(join(repo, 'package.json'))('esbuild')
  await build({ ...options, outfile, sourcemap: false, define: { ...options.define, __MOUSSE_WORKER_PILOT__: JSON.stringify({ profile, botId }) } })
}

async function startService({ home, repo, api, cli = join(repo, 'out', 'cli', 'index.js') }) {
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
  // A new home has no provider entries, and one just added takes a moment to list its models.
  const offered = async () => (await client.request('bots.model.choices')).providers.some((entry) => entry.instanceId === instance && entry.models.some((one) => one.id === model))
  for (const until = Date.now() + 30_000; !(await offered()) && Date.now() < until;) await sleep(500)
  const { bot } = await client.request('bots.create', {
    look: { colour: 'blue', accessory: 'none' }, name: 'Pilot', description,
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
 * Sends every message at its time and watches the chat until all is answered and quiet. No send waits for an answer, or
 * for another send unless it replies to that one. Times are wall clock (ms), as the service's own records are.
 */
export async function drive(client, botId, messages, { timeoutMs = 900_000, pollMs = 250, quietMs = 3000, unansweredMs = 30_000, idleWatchMs = 0 } = {}) {
  /** When each chat row was first seen here, by its id, with the row as last read. */
  const rows = new Map()
  const before = new Set((await client.request('bots.chat.list', { botId, limit: 100 })).messages.map((message) => message.id))
  const startedAt = Date.now()
  const until = startedAt + timeoutMs
  const saved = new Map()
  const sends = messages.map((message, index) => {
    const send = { ...message, submittedAt: null, ackedAt: null, serverId: null, error: null }
    const done = (async () => {
      await sleep(Math.max(0, Math.min(until, startedAt + message.atMs) - Date.now()))
      const target = message.replyTo === undefined ? undefined : await saved.get(message.replyTo)
      if (message.replyTo !== undefined && !target) throw new Error('the message it replies to was not saved')
      if (Date.now() >= until || message.atMs >= timeoutMs) throw new Error('send timed out')
      send.submittedAt = Date.now()
      const { message: row } = await client.request('bots.chat.send', { botId, text: message.text, clientRequestId: `bot-concurrency-${startedAt}-${index}`, ...(target ? { replyTo: target } : {}) })
      send.ackedAt = Date.now()
      send.serverId = row.id
      return row.id
    })().catch((error) => { send.error = error.message; return undefined })
    saved.set(message.id, done)
    return { send, done }
  })
  const allSent = { yes: false }
  void Promise.all(sends.map((entry) => entry.done)).then(() => { allSent.yes = true })

  let polledAt = Date.now()
  let maxPollGapMs = 0
  let failedPolls = 0
  let quietSince
  let outcome
  let waitsOnOwner = 0
  const poll = async () => {
    try {
      const [{ messages: list, open }, { summary }] = await Promise.all([client.request('bots.chat.list', { botId, limit: 100 }), client.request('bots.get', { botId })])
      const now = Date.now()
      maxPollGapMs = Math.max(maxPollGapMs, now - polledAt)
      polledAt = now
      for (const row of list) if (!before.has(row.id)) rows.set(row.id, { row, seenAt: rows.get(row.id)?.seenAt ?? now })
      waitsOnOwner = open?.length ?? 0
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
    if (summary && sentBefore && !busy(summary)) quietSince ??= now
    else if (summary) quietSince = undefined
    const quiet = quietSince === undefined ? 0 : now - quietSince
    const unanswered = sends.some(({ send }) => !answersTo(send, rows).length)
    if (quiet >= quietMs && !unanswered) outcome = 'answered'
    else if (quiet >= unansweredMs || (quiet >= quietMs && sends.every(({ send }) => send.error || answersTo(send, rows).length))) outcome = 'quiet_with_unanswered'
    else if (now >= until) outcome = 'timed_out'
    else await sleep(pollMs)
  }
  const endedAt = Date.now()
  if (outcome !== 'timed_out' && idleWatchMs) for (const idleUntil = endedAt + idleWatchMs; Date.now() < idleUntil;) {
    await sleep(Math.min(1000, Math.max(0, idleUntil - Date.now())))
    await poll()
  }
  return { sends: sends.map((entry) => entry.send), rows, startedAt, endedAt, outcome, waitsOnOwner, maxPollGapMs, failedPolls, idleWatchedMs: outcome !== 'timed_out' && idleWatchMs ? Date.now() - endedAt : null }
}

/** A handoff chip alone shows as a reaction. Count the report when it arrives. */
function hasReplyContent(row) {
  return row.text?.trim() || row.attachments?.length || row.applets?.length || row.cards?.length ||
    row.question || row.questions?.length || row.ask || row.browserAsk || row.action
}

/** The bot's rows that answer `send`: they quote it, or come from the turn that took it. */
function answersTo(send, rows) {
  const turn = rows.get(send.serverId)?.row.activationId
  return [...rows.values()].filter(({ row, seenAt }) => row.author === 'bot' && ['text', 'run_report'].includes(row.kind) &&
    hasReplyContent(row) && send.submittedAt !== null && (time(row.at) ?? seenAt) >= send.submittedAt &&
    send.serverId !== null && (row.replyTo?.id === send.serverId || (turn !== undefined && row.activationId === turn)))
}

// --- what it measured ---------------------------------------------------------------------------------------

/** Reads one of the service's databases; a table or column that build does not have is noted, never a zero. */
function reader(file, missing) {
  const db = existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : undefined
  if (!db) missing.push({ metric: basename(file), why: 'this build wrote no such database' })
  else db.exec('PRAGMA busy_timeout = 5000')
  return {
    rows(table, where = '1', ...values) {
      if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'").get(table)) {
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
  for (const { id } of activations.values()) for (const child of bots.rows('bot_subagent_runs', 'activation_id = ?', id)) {
    const own = run(child.child_run_id)
    if (own) add('subagent', own, id)
  }
  const jobs = bots.rows('bot_jobs', 'bot_id = ?', botId)
  for (const threadId of new Set(jobs.map((job) => job.thread_id)))
    for (const row of runs.rows('runs', 'thread_id = ?', threadId)) if (!spans.some((span) => span.runId === row.run_id)) add('thread', row, jobs.find((job) => job.thread_id === threadId).activation_id)
  return { activations, jobs, spans: spans.filter((span) => span.startedAt !== null && span.startedAt >= since).sort((a, b) => a.startedAt - b.startedAt) }
}

function filesOf(folder) {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name)
    const bytes = readFileSync(path)
    return { path: relative(folder, path).split(sep).join('/'), bytes: bytes.length, sha256: sha256(bytes) }
  }).sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** The report of a run `drive` made, from what it saw and what the service recorded. Times are ms from the first send's slot. */
export function measure({ profileDir, botId, run, conditions, clean, filesBefore = [] }) {
  const unavailable = [
    { metric: 'usefulAnswerMs', why: 'only a person can say which answer was useful; firstReplyMs is the first reply of any kind, a hand-off line included' },
    { metric: 'firstStreamedWordMs', why: 'replies are timed when their message is in the chat, not while they stream' },
    { metric: 'modelRequestOverlap', why: 'spans are whole runs as the service records them; when each provider request ran is not recorded' }
  ]
  const at = (ms) => (ms === null || ms === undefined ? null : Math.round(ms - run.startedAt))
  const bots = reader(join(profileDir, 'bots', 'bots.db'), unavailable)
  const runs = reader(join(profileDir, 'run', 'run.db'), unavailable)
  try {
    const { activations, jobs, spans } = spansOf(bots, runs, botId, run.startedAt)
    const asks = bots.rows('bot_owner_asks', 'bot_id = ?', botId)
    const launches = bots.rows('bot_owner_ask_launches', 'bot_id = ?', botId)
    const notes = bots.rows('bot_work_notes', 'bot_id = ?', botId)

    const answers = run.sends.map((send) => answersTo(send, run.rows).map((entry) => entry.seenAt).sort((a, b) => a - b))
    const messages = run.sends.map((send, index) => {
      const turn = run.rows.get(send.serverId)?.row.activationId ?? null
      return {
        id: send.id, atMs: send.atMs, submittedMs: at(send.submittedAt), lateMs: send.submittedAt === null ? null : at(send.submittedAt) - send.atMs,
        savedAfterMs: send.ackedAt === null ? null : send.ackedAt - send.submittedAt, error: send.error && clean(send.error),
        // How many earlier messages still had no reply when this one went out: 0 throughout means nothing was concurrent.
        unansweredBefore: send.submittedAt === null ? null : run.sends.slice(0, index).filter((earlier, n) => earlier.submittedAt !== null && !(answers[n][0] <= send.submittedAt)).length,
        firstReplyMs: answers[index].length ? answers[index][0] - send.submittedAt : null, lastReplyMs: answers[index].length ? answers[index].at(-1) - send.submittedAt : null,
        binding: {
          messageId: send.serverId, turn, sharesTurnWith: turn ? run.sends.filter((other) => other !== send && run.rows.get(other.serverId)?.row.activationId === turn).map((other) => other.id) : [],
          joinedRunningTurn: notes.some((note) => note.from_message === send.serverId),
          asks: asks.filter((ask) => ask.message_id === send.serverId).map((ask) => ({ ask: ask.ask_id, item: ask.item_id, launches: launches.filter((launch) => launch.ask_id === ask.ask_id).map((launch) => ({ attempt: launch.attempt, kind: launch.kind, state: launch.state, workId: launch.work_id, threadId: launch.thread_id, runId: launch.run_id })) }))
        }
      }
    })

    if (messages.some((message) => message.binding.sharesTurnWith.length)) unavailable.push({ metric: 'which message a shared turn answered', why: 'messages with sharesTurnWith got one turn, so a reply counts for each of them; read the reply for a dropped request' })

    const turns = spans.filter((span) => span.kind === 'chat' || span.kind === 'work')
    const reported = turns.filter((span) => span.usage?.reports > 0)
    const total = (list, column) => (list.length ? list.reduce((sum, span) => sum + Number(span.usage[column]), 0) : null)
    const tokens = (list) => ({ turnsReported: list.length, input: total(list, 'input'), cacheRead: total(list, 'cache_read'), cacheWrite: total(list, 'cache_write'), output: total(list, 'output') })
    if (reported.length < turns.length) unavailable.push({ metric: 'usage', why: `${turns.length - reported.length} of ${turns.length} turns reported no tokens; the totals leave them out` })
    if (spans.some((span) => span.kind === 'subagent' || span.kind === 'thread')) unavailable.push({ metric: 'usage of subagents and handed-off threads', why: 'the bot keeps tokens per turn of its own only; perActivation also counts subagents' })
    const mine = [...new Set(turns.map((span) => span.activationId))]
    const spent = mine.flatMap((id) => bots.rows('bot_spend', 'activation_id = ?', id))
    const micros = spent.reduce((sum, row) => sum + Number(row.committed_usd_micros), 0)
    if (!micros) unavailable.push({ metric: 'usage.costUsd', why: 'the model runtime gave no price' })
    unavailable.push({ metric: 'compactions', why: 'a runtime that does not tell of a compaction looks the same as one that made none' })
    if (run.idleWatchedMs === null) unavailable.push({ metric: 'idle.turnsStarted', why: run.outcome === 'timed_out' ? 'work never went quiet' : 'not watched: give --idle-watch' })
    if (run.waitsOnOwner) unavailable.push({ metric: 'work behind a question', why: 'something waits for its owner, and this script never answers' })
    const idle = run.idleWatchedMs === null ? null : spans.filter((span) => span.startedAt > run.endedAt)
    const kept = new Map(filesBefore.map((file) => [file.path, file.sha256]))

    return {
      version: 1, conditions, outcome: run.outcome, waitsOnOwner: run.waitsOnOwner, durationMs: at(run.endedAt),
      timing: { medianFirstReplyMs: median(messages.map((message) => message.firstReplyMs)), maxPollGapMs: run.maxPollGapMs, failedPolls: run.failedPolls },
      concurrency: { ...overlaps(spans), maxUnansweredBefore: Math.max(...messages.map((message) => message.unansweredBefore ?? 0)) },
      messages,
      spans: spans.map(({ usage, startedAt, endedAt, ...span }) => ({
        ...span, startMs: at(startedAt), endMs: at(endedAt),
        usage: usage?.reports > 0 ? { model: usage.model, input: usage.input, cacheRead: usage.cache_read, cacheWrite: usage.cache_write, output: usage.output, lastPrompt: usage.last_prompt, freshContext: usage.fresh_context === 1, context: usage.context_gen, compactions: usage.compactions, tools: usage.tools, toolChars: usage.tools_chars, systemChars: usage.system_chars } : null
      })),
      usage: {
        chat: tokens(reported.filter((span) => span.kind === 'chat')), work: tokens(reported.filter((span) => span.kind === 'work')), costUsd: micros ? micros / 1e6 : null,
        perActivation: mine.flatMap((id) => bots.rows('bot_counters', 'activation_id = ?', id)).map((row) => ({ activationId: row.activation_id, requests: row.requests || null, toolCalls: row.tool_calls, input: row.input_tokens || null, output: row.output_tokens || null }))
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
      effort: { type: 'string' }, 'local-model': { type: 'string' }, bot: { type: 'string' }, 'worker-pilot': { type: 'boolean' }, timeout: { type: 'string', default: '900' }, 'idle-watch': { type: 'string', default: '0' }, out: { type: 'string' }, 'keep-running': { type: 'boolean' }, help: { type: 'boolean' }
    } })
    if (values.help || !values.home || !values.scenario) throw new Error('usage: node scripts/bot-concurrency.mjs --home <throwaway home> --scenario <file.json> [...]; the options are at the top of the script')
    if (values['worker-pilot'] && (!/^bot-[0-9a-f]{12}$/.test(values.bot ?? '') || values['keep-running']))
      throw new Error('--worker-pilot requires --bot from a previous run and stops its temporary service on exit')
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
  const pilotCli = values['worker-pilot'] ? join(repo, 'out', 'cli', `pilot-${randomUUID()}.js`) : undefined
  if (pilotCli) process.once('exit', () => rmSync(pilotCli, { force: true }))
  // The service is its own process group, so Ctrl+C here would leave it running.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => void Promise.resolve(service?.stop()).finally(() => process.exit(code)))
  try {
    // The client is the measured checkout's own, so an older service is spoken to as it expects.
    if (pilotCli) await buildPilot(repo, home, values.bot, pilotCli)
    service = await startService({ home, repo, cli: pilotCli, api: await loadLocalMmsClient(repo) })
    const { client } = service
    clean = cleaner({ home, secrets: [client.token] })
    const botId = values.bot ?? await makeBot(client, { instance, model: values.model, effort: values.effort, description: scenario.description, localModel: values['local-model'] })
    const { slots } = await client.request('bots.model.get', { botId })
    const conditions = { ...commitOf(repo), scenario: scenario.sha256, instance: slots.talk?.instanceId ?? null, model: slots.talk?.model ?? null, effort: slots.talk?.effort ?? null, workModel: slots.work?.model ?? null, continuedBot: Boolean(values.bot), workerPilot: Boolean(pilotCli), platform: process.platform }
    const filesBefore = filesOf(join(client.profileDir, 'bots', 'files', botId))
    console.error(`bot ${botId}: sending ${scenario.messages.length} messages`)
    const run = await drive(client, botId, scenario.messages, limits)
    const report = { ...measure({ profileDir: client.profileDir, botId, run, conditions, clean, filesBefore }), botId }
    const text = `${JSON.stringify(report, null, 2)}\n`
    if (values.out) writeFileSync(values.out, text, { mode: 0o600 })
    else process.stdout.write(text)
    console.error(`${report.outcome}: ${report.concurrency.max} runs at once at most, ${report.concurrency.maxUnansweredBefore} earlier messages unanswered at a send, median first reply ${report.timing.medianFirstReplyMs ?? '-'} ms; ${report.unavailable.length} notes on what is not measured`)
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
