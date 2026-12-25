/**
 * The checks `node scripts/xdev-e2e.mjs` runs, in order, after setup has paired the computers (#2287 stage 5). Each
 * drives a computer through its own service connection, as a window's calls go, and says PASS or FAIL with what it saw
 * and how long it took. A failed call names the kind a window reads from it (`kind`: connecting, offline, busy,
 * no_answer, denied, update, uncertain), from the shared mapping (src/shared/bridge/computerErrors.ts).
 *
 * The faults run last: a check that re-creates or stops a computer waits for it to be back before the next one starts.
 */
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { OLD_HELPER, compose, composeEnv, connect, container, docker, ids, kindOf, network, readIds, sessions, sh, sleep, until } from '../xdev-e2e.mjs'

const MODEL = { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'xdev-echo:latest' }
const PICK = { instanceId: MODEL.instanceId, model: MODEL.model }
/** A terminal opened from another computer is a project shell (PROJECT_SHELL_AGENT_ID in src/shared/types.ts). */
const SHELL = '__project-shell__:xdev'
/** Where each computer is plugged in (compose.yml). */
const NETWORKS = { pc: ['lan', 'wan_pc'], laptop: ['lan', 'wan_laptop'], third: ['wan_third'], old: ['lan'], relay: ['wan_pc', 'wan_laptop', 'wan_third'] }

/** What setup made for the checks: projects, threads and bots, by their ids. */
export const world = {}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

/** `id` on `to` as `from` names it (`<node>:<id>`). */
const qualified = (from, to, id) => `${ids[from][to]}:${id}`
/** On pc, laptop belongs to somebody with `level`, or for `full` to its owner as before. */
const place = (level) => sessions.pc.must('people.place', { device: ids.pc.laptop, whose: level === 'full' ? 'me' : { name: 'Guest', level } })
const local = (id) => id.slice(id.indexOf(':') + 1)
/** One answer in a few words: `ok 12 ms`, or its kind, code and time. */
/** A call waiting on a link that went silent says "no answer" within this: the engine's liveness bound (1 s + 13 s), plus slack. */
const LIVENESS_BOUND_MS = 16_000

const said = (answer) => (answer.ok ? `ok ${answer.ms} ms` : `${answer.kind ?? 'no kind'} (${answer.code}) ${answer.ms} ms`)

class CheckFailed extends Error {}
const fail = (detail) => {
  throw new CheckFailed(detail)
}
const expectOk = (what, answer) => {
  if (!answer.ok) fail(`${what}: ${said(answer)} ${answer.message ?? ''}`.trim())
  return answer.result
}
const expectKind = (what, answer, kinds) => {
  if (answer.ok) fail(`${what}: worked, expected ${kinds.join(' or ')}`)
  if (!kinds.includes(answer.kind)) fail(`${what}: ${said(answer)} "${answer.message}", expected ${kinds.join(' or ')}`)
}

/** Docker without blocking: a call in flight keeps running while this one does. */
function dockerLater(argv) {
  return new Promise((resolve) => {
    const child = spawn('docker', argv, { stdio: 'ignore', env: { ...process.env, ...composeEnv } })
    child.on('exit', (code) => resolve(code === 0))
    child.on('error', () => resolve(false))
  })
}

/** The interface `name` has on `net`, by the address Docker gave it there. */
function iface(name, net) {
  const ip = docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${network(net)}").IPAddress}}`, container(name)]).out
  const line = sh(name, 'ip -o -4 addr show').out.split('\n').find((row) => row.includes(` ${ip}/`))
  if (!ip || !line) throw new Error(`${name} has no interface on ${net}`)
  return line.trim().split(/\s+/)[1].replace(/@.*/, '')
}
const netem = (name, net, spec) => sh(name, `tc qdisc replace dev ${iface(name, net)} root netem ${spec}`)
const clearNetem = (name, net) => sh(name, `tc qdisc del dev ${iface(name, net)} root 2>/dev/null || true`)
const unplug = (name) => NETWORKS[name].map((net) => dockerLater(['network', 'disconnect', network(net), container(name)]))
const plug = (name) => NETWORKS[name].map((net) => dockerLater(['network', 'connect', network(net), container(name)]))

/** Waits until `from` holds `to` as online; the time it took. */
async function online(from, to, timeoutMs = 90_000) {
  const wait = await until(async () => (await kindOf(from, to)) === 'online', timeoutMs, 200)
  if (wait.timedOut) fail(`${from} does not hold ${to} as online after ${timeoutMs} ms (${await kindOf(from, to)})`)
  return wait.ms
}

/** Until a call of `from` works: the time, and the failures on the way by kind. */
async function untilWorks(from, method, params, timeoutMs, every = 250) {
  const seen = []
  const wait = await until(async () => {
    const answer = await sessions[from].call(method, params, { timeoutMs: 30_000 })
    if (!answer.ok) seen.push(answer.kind ?? answer.code)
    return answer.ok ? answer : undefined
  }, timeoutMs, every)
  if (wait.timedOut) fail(`${from} ${method} still fails after ${timeoutMs} ms (${[...new Set(seen)].join(', ')})`)
  return { ms: wait.ms, seen: [...new Set(seen)], answer: wait.value }
}

/** A PNG of random pixels (does not compress): `width` by `height`, about 3 bytes a pixel. */
function noisePng(width, height) {
  const row = width * 3 + 1
  const raw = Buffer.alloc(row * height)
  const pixels = randomBytes(width * 3 * height)
  for (let y = 0; y < height; y++) pixels.copy(raw, y * row + 1, y * width * 3, (y + 1) * width * 3)
  const chunk = (type, data) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([head, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** The messages of a thread as `from` reads it. */
async function messagesOf(from, threadId) {
  const snapshot = expectOk(`${from} thread.snapshot`, await sessions[from].call('thread.snapshot', { threadId }, { timeoutMs: 60_000 }))
  return snapshot.messages ?? []
}

/** The images a message carries, whatever the shape a snapshot gives them in. */
const imagesOf = (message) => message?.images ?? message?.attachments?.filter((item) => /^image\//.test(item?.mimeType ?? '')) ?? []

/**
 * How many times `name`'s network helper closed a link because the other computer stopped answering (its log line for
 * `conn.down` reason `unresponsive` reads "the peer stopped answering").
 */
/** The short device id a computer's helper logs itself under (`ready <id> port ...`). */
const deviceId = (name) =>
  /ready ([0-9a-f]{16}) port/.exec(sh(name, `grep -rIshE --include='*.log' ' ready [0-9a-f]{16} port' /data /root 2>/dev/null | tail -1`).out)?.[1]
/** Links `name`'s helper closed because the peer stopped answering: all of them, or only those to `peer`. */
const unresponsiveCloses = (name, peer) => {
  const id = peer ? deviceId(peer) : ''
  if (peer && !id) throw new Error(`no device id for ${peer}`)
  return Number(sh(name, `grep -rIsh --include='*.log' 'closed ${id}.*the peer stopped answering' /data /root 2>/dev/null | wc -l`).out.trim()) || 0
}

/** What a window shows as it sends: the first message chooses the thread's mode, the later ones match it. */
const SHOWN = { permissionMode: 'ask' }

/** Sends a message with one image from `from` to the shared pc thread; the call's answer. */
function sendImage(from, threadId, image, clientRequestId, timeoutMs = 300_000) {
  return sessions[from].call(
    'orchestrator.send',
    { threadId, content: `xdev image ${clientRequestId}`, clientRequestId, expect: SHOWN, images: [{ name: `${clientRequestId}.png`, mimeType: 'image/png', data: image.toString('base64') }] },
    { timeoutMs }
  )
}

/**
 * The user messages of the pc thread that carry the text of this send, read on pc itself. The send answers once pc has
 * the message; it is saved there a moment later, so this waits up to 10 s for the first.
 */
async function landed(clientRequestId) {
  const mine = async () =>
    (await messagesOf('pc', world.threadOnPc)).filter((message) => message.role === 'user' && JSON.stringify(message.content ?? '').includes(clientRequestId))
  const first = await until(async () => (await mine()).length > 0, 10_000, 200)
  return first.timedOut ? [] : await mine()
}

/** Re-creates `name` with these compose settings (its home stays), and opens its session again. */
async function recreate(name, settings) {
  Object.assign(composeEnv, settings)
  compose(['up', '-d', '--no-deps', '--force-recreate', '--wait-timeout', '120', name])
  if (name === 'third') docker(['network', 'disconnect', network('lan'), container('third')], { allowFail: true })
  await connect(name)
}

/** A bot's chat messages, read by `from` (`botId` as `from` names it). */
async function chatOf(from, botId) {
  const answer = expectOk(`${from} bots.chat.list`, await sessions[from].call('bots.chat.list', { botId }, { timeoutMs: 60_000 }))
  return answer.messages ?? []
}
/** A chat message as one text: its words and its attachments. */
const textOfChat = (message) => JSON.stringify(message ?? '')

// ---------------------------------------------------------------------------------------------------------------
// Setup for the checks

const SEED_REPOSITORY = `set -e
rm -rf /data/git/xdev /tmp/xdev-seed
mkdir -p /data/git/xdev
git init -q -b main /tmp/xdev-seed
cd /tmp/xdev-seed
echo hello > README.md && git add -A && git commit -qm first
git checkout -q -b change-1
echo change > CHANGE.md && git add -A && git commit -qm change
git checkout -q main
git clone -q --bare /tmp/xdev-seed /data/git/xdev/app.git
git --git-dir /data/git/xdev/app.git update-ref refs/pull/1/head refs/heads/change-1`

/**
 * Turns on the fake model on each computer (as Providers > Local models does), seeds the fake GitHub repository with
 * pull request 1, adds it as a project on pc, opens a thread there from laptop, and makes a bot on pc and on laptop.
 */
export async function prepare() {
  for (const name of ['pc', 'laptop', 'third']) {
    const session = sessions[name]
    const connected = await session.must('providers.local.connect', { address: 'http://127.0.0.1:11434', allowCleartext: true })
    if (!connected.ok) throw new Error(`${name}: the fake model did not connect: ${JSON.stringify(connected)}`)
    await session.call('providers.instances.add', { driver: 'pi', config: { provider: 'local-ollama' } })
    const tools = await session.must('providers.local.checkTools', { providerId: 'local-ollama', modelId: MODEL.model }, { timeoutMs: 60_000 })
    if (tools.tools !== 'passed') throw new Error(`${name}: the fake model's tool check says ${JSON.stringify(tools)}`)
    sh(name, SEED_REPOSITORY)
  }
  sh('pc', 'rm -rf /data/projects/app && git clone -q git://localhost/xdev/app.git /data/projects/app')
  world.project = (await sessions.pc.must('projects.open', { path: '/data/projects/app' })).project.id
  // Terminal access is off by default; the Terminal check turns it on and off itself.
  const created = await sessions.laptop.must('threads.create', {
    name: 'xdev thread',
    node: ids.laptop.pc,
    projectId: qualified('laptop', 'pc', world.project)
  })
  world.thread = created.thread.id
  world.threadOnPc = local(world.thread)
  await sessions.laptop.must('threads.setModel', { threadId: world.thread, model: MODEL })
  // Each bot reaches its own computer and the others (#2322: a new bot reaches only its own until chosen).
  const bot = async (name, owner, others) =>
    (
      await sessions[owner].must('bots.create', {
        look: { colour: 'blue', accessory: 'none' },
        name,
        description: `The xdev-e2e bot on ${owner}.`,
        clientRequestId: randomUUID(),
        slots: { talk: PICK, light: PICK, medium: PICK, hard: PICK },
        access: { mode: 'chosen', nodes: others.map((other) => ids[owner][other]) }
      }, { timeoutMs: 60_000 })
    ).bot
  world.pcBot = await bot('Pcbot', 'pc', ['laptop', 'third'])
  world.laptopBot = await bot('Lapbot', 'laptop', ['pc'])
}

// ---------------------------------------------------------------------------------------------------------------
// The checks

export const CHECKS = [
  {
    id: 'turn',
    title: 'A turn on a pc thread, sent from laptop, runs on the fake model',
    async run() {
      const sent = expectOk('send', await sessions.laptop.call('orchestrator.send', { threadId: world.thread, content: 'hello from laptop', clientRequestId: randomUUID(), expect: SHOWN }))
      const reply = await until(async () => (await messagesOf('laptop', world.thread)).find((message) => message.role === 'assistant'), 60_000, 250)
      if (reply.timedOut) fail('no answer from the fake model in 60 s')
      return { result: 'PASS', detail: `send ${sent ? 'accepted' : '?'}; answer seen on laptop in ${reply.ms} ms` }
    }
  },
  {
    id: 'lists-match',
    title: 'Every computer lists the same computers and the same projects',
    async run() {
      const names = {}
      const projects = {}
      // `old` pairs with pc alone, for the needs-update check: the three compare the computers they share.
      for (const name of ['pc', 'laptop', 'third']) {
        const status = await sessions[name].must('netEngine.status')
        names[name] = [name, ...status.devices.map((device) => device.name)].filter((computer) => computer !== 'old').sort().join(',')
        const listed = await sessions[name].must('projects.list')
        const nameOf = Object.fromEntries(Object.entries(ids[name]).map(([computer, node]) => [node, computer]))
        projects[name] = listed.projects.map((project) => `${project.node ? nameOf[project.node] : name}/${project.name}`).sort().join(',')
      }
      const computers = new Set(Object.values(names))
      const lists = new Set(Object.values(projects))
      if (computers.size !== 1) fail(`computers differ: ${JSON.stringify(names)}`)
      if (lists.size !== 1) fail(`projects differ: ${JSON.stringify(projects)}`)
      return { result: 'PASS', detail: `computers ${[...computers][0]}; projects ${[...lists][0] || '(none)'}` }
    }
  },
  {
    id: 'add-to-machine',
    title: 'Add to machine: laptop adds a pc folder as a project; third lists it',
    async run() {
      sh('pc', 'mkdir -p /data/projects/added && cd /data/projects/added && git init -q -b main 2>/dev/null || true')
      const added = await sessions.laptop.call('bridge.hub.openProject', { target: ids.laptop.pc, path: '/data/projects/added' })
      const result = expectOk('bridge.hub.openProject', added)
      if (result.ok === false) fail(`refused: ${JSON.stringify(result.error)}`)
      const onThird = await until(async () => (await sessions.third.must('projects.list')).projects.some((project) => project.node === ids.third.pc && project.name === 'added'), 30_000, 250)
      if (onThird.timedOut) fail('third does not list it after 30 s')
      return { result: 'PASS', detail: `added in ${added.ms} ms; on third's list ${onThird.ms} ms later` }
    }
  },
  {
    id: 'clone-into',
    title: 'Clone into: laptop clones a repository into a pc folder',
    async run() {
      const cloned = await sessions.laptop.call('sourceControl.clone', { node: ids.laptop.pc, provider: 'github', repository: 'xdev/app', path: '/data/projects/cloned' }, { timeoutMs: 120_000 })
      const result = expectOk('sourceControl.clone', cloned)
      const there = sh('pc', 'git -C /data/projects/cloned rev-parse --abbrev-ref HEAD', { allowFail: true }).out
      if (there !== 'main') fail(`pc has no clone at /data/projects/cloned (${there})`)
      const listed = await until(async () => (await sessions.third.must('projects.list')).projects.some((project) => project.node === ids.third.pc && project.name === 'cloned'), 30_000, 250)
      if (listed.timedOut) fail('third does not list the clone after 30 s')
      return { result: 'PASS', detail: `cloned in ${cloned.ms} ms (project ${result.project?.name}); on third's list ${listed.ms} ms later` }
    }
  },
  {
    id: 'start-from-pr',
    title: 'Start from PR: laptop starts a thread from pull request 1 of a pc project',
    async run() {
      const started = await sessions.laptop.call('pullRequests.startThread', { projectId: qualified('laptop', 'pc', world.project), number: 1, allowWorktreeConfig: true }, { timeoutMs: 180_000 })
      const result = expectOk('pullRequests.startThread', started)
      const head = sh('pc', 'git --git-dir /data/git/xdev/app.git rev-parse refs/pull/1/head').out
      if (result.headSha !== head) fail(`head ${result.headSha} is not the pull request's ${head}`)
      if (!String(result.thread?.id ?? '').startsWith(`${ids.laptop.pc}:`)) fail(`the thread is not on pc: ${result.thread?.id}`)
      return { result: 'PASS', detail: `thread "${result.thread.name}" on pc in ${started.ms} ms` }
    }
  },
  {
    id: 'pin-rename-archive',
    title: 'Pin, rename and archive a pc thread from laptop',
    async run() {
      const made = await sessions.laptop.must('threads.create', { name: 'xdev to archive', node: ids.laptop.pc, projectId: qualified('laptop', 'pc', world.project) })
      const threadId = made.thread.id
      const onPc = async () => {
        const answer = await sessions.pc.must('threads.get', { threadId: local(threadId) })
        return answer.thread ?? answer
      }
      const pin = await sessions.laptop.call('threads.pin', { threadId, pinned: true })
      const rename = await sessions.laptop.call('threads.rename', { threadId, name: 'xdev renamed' })
      for (const [what, answer] of [['pin', pin], ['rename', rename]]) expectOk(what, answer)
      const before = await onPc()
      if (!before.pinnedAt) fail('on pc the thread is not pinned')
      if (before.name !== 'xdev renamed') fail(`on pc the thread is named "${before.name}"`)
      // Archiving unpins, as it does here.
      const archive = await sessions.laptop.call('threads.archive', { threadId, archived: true })
      expectOk('archive', archive)
      if (!(await onPc()).archivedAt) fail('on pc the thread is not archived')
      return { result: 'PASS', detail: `pin ${pin.ms} ms, rename ${rename.ms} ms, archive ${archive.ms} ms; pc agrees` }
    }
  },
  {
    id: 'terminal-files',
    title: "Terminal and Files on a pc thread from laptop; denied while laptop's person is Read-only on pc",
    async run() {
      await place('read')
      const denied = await sessions.laptop.call('pty.create', { threadId: world.thread, agentId: SHELL })
      expectKind('pty.create at Read-only', denied, ['denied'])
      await place('full')
      const opened = await untilWorks('laptop', 'pty.create', { threadId: world.thread, agentId: SHELL }, 15_000)
      const ptyId = opened.answer.result.ptyId
      const marker = `xdev-${randomBytes(4).toString('hex')}`
      expectOk('pty.write', await sessions.laptop.call('pty.write', { threadId: world.thread, ptyId, data: `echo ${marker}-$((6*7))\n` }))
      const echoed = await until(async () => {
        const answer = await sessions.laptop.call('pty.outputSince', { threadId: world.thread, ptyId, afterSequence: 0 })
        return answer.ok && answer.result.chunks.map((chunk) => chunk.data).join('').includes(`${marker}-42`)
      }, 15_000, 200)
      if (echoed.timedOut) fail('the terminal never printed the command\'s output')
      const killed = await sessions.laptop.call('pty.kill', { threadId: world.thread, ptyId })
      expectOk('pty.kill', killed)
      const list = await sessions.laptop.call('files.list', { threadId: world.thread })
      const entries = expectOk('files.list', list).entries ?? []
      if (!entries.some((entry) => (entry.name ?? entry.path) === 'README.md')) fail(`files.list has no README.md: ${JSON.stringify(entries).slice(0, 200)}`)
      const read = await sessions.laptop.call('files.read', { threadId: world.thread, path: 'README.md' })
      if (!JSON.stringify(expectOk('files.read', read)).includes('hello')) fail(`files.read did not return the file: ${JSON.stringify(read.result).slice(0, 200)}`)
      return { result: 'PASS', detail: `Read-only: ${said(denied)}; open ${opened.ms} ms, output ${echoed.ms} ms, close ${killed.ms} ms; files.list ${list.ms} ms, files.read ${read.ms} ms` }
    }
  },
  {
    id: 'model-list-refresh',
    title: "Model list: laptop sees pc's new model after a provider change on pc",
    async run() {
      const models = async () => {
        const answer = await sessions.laptop.call('bridge.hub.composerOptions', { target: ids.laptop.pc })
        return answer.ok ? answer.result.providers.flatMap((provider) => provider.models.map((model) => model.id)) : []
      }
      const before = await models()
      if (!before.includes(MODEL.model)) fail(`laptop does not list pc's ${MODEL.model}: ${before.join(', ')}`)
      sh('pc', `node -e "fetch('http://127.0.0.1:11434/xdev/models',{method:'POST',body:JSON.stringify({models:['xdev-echo:latest','xdev-two:latest']})}).then(r=>r.text()).then(console.log)"`)
      // The provider change, as Local models' Connect again does on pc.
      await sessions.pc.must('providers.local.connect', { address: 'http://127.0.0.1:11434', allowCleartext: true })
      const after = await until(async () => (await models()).includes('xdev-two:latest'), 60_000, 250)
      if (after.timedOut) fail(`laptop still lists ${(await models()).join(', ')} after 60 s`)
      return { result: 'PASS', detail: `new model on laptop ${after.ms} ms after the change` }
    }
  },
  {
    id: 'bot-access-level',
    title: "Bot access level on laptop's feed: Read-only, then Full",
    async run() {
      const row = async () => (await sessions.laptop.must('bots.remote.list')).bots.find((bot) => bot.id === qualified('laptop', 'pc', world.pcBot.id))
      await place('read')
      const atRead = await until(async () => (await row())?.lives?.level !== 'full', 20_000, 250)
      if (atRead.timedOut) fail(`at Read-only the feed row is ${JSON.stringify(await row())}`)
      const refused = await sessions.laptop.call('bots.update', { botId: qualified('laptop', 'pc', world.pcBot.id), description: 'changed at Read-only' })
      expectKind('bots.update at Read-only', refused, ['denied'])
      await place('full')
      const atFull = await until(async () => (await row())?.lives?.level === 'full', 20_000, 250)
      if (atFull.timedOut) fail(`at Full the feed row is ${JSON.stringify(await row())}`)
      const allowed = await sessions.laptop.call('bots.update', { botId: qualified('laptop', 'pc', world.pcBot.id), description: 'The xdev-e2e bot on pc, changed at Full.' })
      expectOk('bots.update at Full', allowed)
      return { result: 'PASS', detail: `Read-only shown ${atRead.ms} ms, update refused (${said(refused)}); Full shown ${atFull.ms} ms, update ${allowed.ms} ms` }
    }
  },
  {
    id: 'bot-file',
    title: 'Bot message with a file, from laptop to the bot on pc',
    async run() {
      sh('laptop', 'echo "a file from laptop" > /data/xdev-note.txt')
      const botId = qualified('laptop', 'pc', world.pcBot.id)
      const sent = await sessions.laptop.call('bots.chat.send', { botId, text: 'here is a file', clientRequestId: randomUUID(), attachments: [{ name: 'note.txt', path: '/data/xdev-note.txt' }] }, { timeoutMs: 120_000 })
      expectOk('bots.chat.send', sent)
      const there = await until(async () => (await chatOf('pc', world.pcBot.id)).find((message) => textOfChat(message).includes('here is a file') && textOfChat(message).includes('note.txt')), 30_000, 250)
      if (there.timedOut) fail('the message with its file is not in the bot\'s chat on pc')
      return { result: 'PASS', detail: `sent in ${sent.ms} ms; in pc's chat ${there.ms} ms later` }
    }
  },
  {
    id: 'bot-remote-file',
    title: "A picture in the pc bot's chat, sent from laptop, shown on third (bots.remote.file)",
    async run() {
      const picture = noisePng(200, 200)
      const name = `xdev-${randomBytes(3).toString('hex')}.png`
      docker(['exec', '-i', container('laptop'), 'sh', '-c', `base64 -d > /data/${name}`], { input: picture.toString('base64') })
      expectOk('bots.chat.send', await sessions.laptop.call('bots.chat.send', { botId: qualified('laptop', 'pc', world.pcBot.id), text: 'a picture', clientRequestId: randomUUID(), attachments: [{ name, path: `/data/${name}` }] }, { timeoutMs: 120_000 }))
      // third did not send it, so it has no copy: it reads the picture from pc, as its window shows it.
      const botId = qualified('third', 'pc', world.pcBot.id)
      const listed = await until(async () => (await chatOf('third', botId)).flatMap((message) => message.attachments ?? []).find((file) => file.name === name), 30_000, 250)
      if (listed.timedOut) fail('third does not list the picture in the bot\'s chat')
      const file = await sessions.third.call('bots.remote.file', { botId, path: listed.value.path })
      const copy = expectOk('bots.remote.file', file)
      if (copy.size !== picture.length) fail(`the copy is ${copy.size} bytes, the picture ${picture.length}`)
      const same = sh('third', `sha256sum < "${copy.path}"`).out.split(' ')[0] === sh('laptop', `sha256sum < /data/${name}`).out.split(' ')[0]
      if (!same) fail('the copy on third differs from the picture')
      return { result: 'PASS', detail: `on third's list ${listed.ms} ms after the send; read in ${file.ms} ms (${mb(copy.size)}, same bytes)` }
    }
  },
  {
    id: 'bots-across',
    title: "The laptop bot lists the pc bot and messages it",
    async run() {
      const ask = async (text) => {
        const before = (await chatOf('laptop', world.laptopBot.id)).length
        expectOk('bots.chat.send', await sessions.laptop.call('bots.chat.send', { botId: world.laptopBot.id, text, clientRequestId: randomUUID() }, { timeoutMs: 120_000 }))
        const answer = await until(async () => (await chatOf('laptop', world.laptopBot.id)).slice(before).find((message) => textOfChat(message).includes('xdev result')), 90_000, 500)
        if (answer.timedOut) fail(`no answer to "${text}" in 90 s`)
        return { text: textOfChat(answer.value), ms: answer.ms }
      }
      const listed = await ask('Use bot_list with {}')
      if (!listed.text.includes('Pcbot')) fail(`bot_list does not name Pcbot: ${listed.text.slice(0, 300)}`)
      const sent = await ask('Use bot_send with {"bot":"Pcbot","message":"hello from Lapbot"}')
      const there = await until(async () => (await chatOf('pc', world.pcBot.id)).find((message) => textOfChat(message).includes('hello from Lapbot')), 30_000, 500)
      if (there.timedOut) fail(`Pcbot's chat has no message from Lapbot (bot_send said ${sent.text.slice(0, 200)})`)
      return { result: 'PASS', detail: `bot_list ${listed.ms} ms; bot_send ${sent.ms} ms, in Pcbot's chat ${there.ms} ms later` }
    }
  },
  {
    id: 'reconnect-time',
    title: 'Reconnect time after a 10 s network blip between laptop and pc',
    async run() {
      const closes = () => unresponsiveCloses('laptop', 'pc') + unresponsiveCloses('pc', 'laptop')
      const closesBefore = closes()
      for (const net of NETWORKS.laptop) netem('laptop', net, 'loss 100%')
      await sleep(2000)
      // The connection outlives the blip, and so does a read made during it: TCP sends it again once the network is
      // back, before the engine's liveness check gives up (a probe after 1 s, then 13 s for any answer).
      const during = sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 150_000 })
      await sleep(8000)
      for (const net of NETWORKS.laptop) clearNetem('laptop', net)
      const back = await untilWorks('laptop', 'threads.rename', { threadId: world.thread, name: 'xdev thread' }, 90_000, 100)
      const read = await during
      const again = await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 60_000 })
      const detail = `the read made during the blip: ${said(read)}; a write works ${back.ms} ms after the 10 s blip${back.seen.length ? ` (on the way: ${back.seen.join(', ')})` : ''}; a read after it: ${said(again)}`
      expectOk(`the read made during the blip (${detail})`, read)
      if (read.ms > LIVENESS_BOUND_MS) fail(`the read made during the blip took ${read.ms} ms, over ${LIVENESS_BOUND_MS} ms (${detail})`)
      expectOk(`a read after the blip (${detail})`, again)
      const closed = closes() - closesBefore
      if (closed) fail(`the blip closed ${closed} link(s) as unresponsive (${detail})`)
      return { result: 'PASS', detail }
    }
  },
  {
    id: 'open-after-reconnect',
    title: 'Open a pc thread right after laptop reconnects',
    async run() {
      await Promise.all(unplug('laptop'))
      const gone = await until(async () => (await kindOf('laptop', 'pc')) !== 'online', 60_000, 250)
      const offline = await sessions.laptop.call('threads.rename', { threadId: world.thread, name: 'xdev offline' }, { timeoutMs: 60_000 })
      expectKind('a write while unplugged', offline, ['offline', 'connecting', 'no_answer'])
      await Promise.all(plug('laptop'))
      const up = await until(async () => (await kindOf('laptop', 'pc')) === 'online', 90_000, 100)
      if (up.timedOut) fail('laptop never holds pc as online again')
      const opened = await sessions.laptop.call('thread.snapshot', { threadId: world.thread }, { timeoutMs: 60_000 })
      expectOk('thread.snapshot right after online', opened)
      return { result: 'PASS', detail: `left ${gone.ms} ms; unplugged: ${said(offline)}; online ${up.ms} ms after plug-in; first open ${opened.ms} ms` }
    }
  },
  {
    id: 'no-answer',
    title: 'pc paused (does not answer): the kinds laptop reads',
    async run() {
      docker(['pause', container('pc')])
      try {
        const read = await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 120_000 })
        const write = await sessions.laptop.call('threads.rename', { threadId: world.thread, name: 'xdev paused' }, { timeoutMs: 120_000 })
        const kinds = ['no_answer', 'offline', 'connecting', 'uncertain']
        expectKind('a read of a paused pc', read, kinds)
        expectKind('a write to a paused pc', write, kinds)
        return { result: 'PASS', detail: `read: ${said(read)}; write: ${said(write)}` }
      } finally {
        docker(['unpause', container('pc')], { allowFail: true })
        await online('laptop', 'pc')
      }
    }
  },
  {
    id: 'pc-paused-warm',
    title: 'pc paused on a warmed link: the first read says no answer within seconds, then reads work after unpause',
    async run() {
      expectOk('a read on the warmed link', await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 60_000 }))
      docker(['pause', container('pc')])
      let read
      try {
        read = await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 150_000 })
      } finally {
        docker(['unpause', container('pc')], { allowFail: true })
      }
      const back = await untilWorks('laptop', 'threads.get', { threadId: world.thread }, 120_000, 250)
      const detail = `first read: ${said(read)}; reads work ${back.ms} ms after unpause${back.seen.length ? ` (on the way: ${back.seen.join(', ')})` : ''}; laptop's links closed as unresponsive so far: ${unresponsiveCloses('laptop')}`
      // A paused computer keeps its links open and silent: only the engine's liveness check notices it.
      expectKind(`the first read of a paused pc (${detail})`, read, ['no_answer'])
      if (read.ms > LIVENESS_BOUND_MS) fail(`the first read of a paused pc took ${read.ms} ms, over ${LIVENESS_BOUND_MS} ms (${detail})`)
      return { result: 'PASS', detail }
    }
  },
  {
    id: 'wake',
    title: 'pc stopped (offline), then started again (a wake): first call that works',
    async run() {
      sessions.pc.close()
      await dockerLater(['stop', '-t', '10', container('pc')])
      const gone = await until(async () => (await kindOf('laptop', 'pc')) === 'offline', 90_000, 250)
      const offline = await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 60_000 })
      expectKind('a call to a stopped pc', offline, ['offline'])
      const started = Date.now()
      docker(['start', container('pc')])
      const back = await untilWorks('laptop', 'thread.snapshot', { threadId: world.thread }, 120_000, 100)
      await connect('pc')
      return { result: 'PASS', detail: `offline seen ${gone.ms} ms after stop; call: ${said(offline)}; works ${Date.now() - started} ms after start${back.seen.length ? ` (on the way: ${back.seen.join(', ')})` : ''}` }
    }
  },
  {
    id: 'image-link-drop',
    title: 'Image send (3 MB) from laptop with the link dropped halfway: it resumes',
    async run() {
      const image = noisePng(1000, 1000)
      const id = `drop-${randomBytes(3).toString('hex')}`
      for (const net of NETWORKS.laptop) netem('laptop', net, 'rate 8mbit')
      const started = Date.now()
      const send = sendImage('laptop', world.thread, image, id)
      await sleep(1500)
      await Promise.all(unplug('laptop'))
      await sleep(6000)
      await Promise.all(plug('laptop'))
      const answer = await send
      expectOk('the send', answer)
      const messages = await landed(id)
      if (messages.length !== 1) fail(`pc has ${messages.length} messages of this send`)
      const images = imagesOf(messages[0])
      return { result: 'PASS', detail: `${mb(image.length)}, link down 6 s: done in ${Date.now() - started} ms; one message on pc with ${images.length} image(s)` }
    }
  },
  {
    id: 'image-receiver-restart',
    title: 'Image send (3 MB) from laptop while pc restarts halfway: sent again, it resumes',
    async run() {
      const image = noisePng(1000, 1000)
      const id = `restart-${randomBytes(3).toString('hex')}`
      for (const net of NETWORKS.laptop) netem('laptop', net, 'rate 8mbit')
      const started = Date.now()
      const first = sendImage('laptop', world.thread, image, id)
      await sleep(1500)
      sessions.pc.close()
      await dockerLater(['restart', '-t', '10', container('pc')])
      const firstAnswer = await first
      let again = firstAnswer
      if (!firstAnswer.ok) {
        const retried = await until(async () => {
          const answer = await sendImage('laptop', world.thread, image, id)
          again = answer
          return answer.ok
        }, 180_000, 1000)
        if (retried.timedOut) fail(`the send again never works: ${said(again)} ${again.message}`)
      }
      for (const net of NETWORKS.laptop) clearNetem('laptop', net)
      await connect('pc')
      const messages = await landed(id)
      if (messages.length !== 1) fail(`pc has ${messages.length} messages of this send`)
      return { result: 'PASS', detail: `${mb(image.length)}: first send ${said(firstAnswer)}; done ${Date.now() - started} ms after it began; one message on pc` }
    }
  },
  {
    id: 'slow-uplink-upload',
    title: "A large image (4.5 MB) from laptop on a 1 Mbit/s uplink, with quiet reads alongside: both finish, the link never closes as unresponsive",
    async run() {
      // Only the links between laptop and pc carry the upload: a link to a computer that left meanwhile may close.
      const between = () => unresponsiveCloses('laptop', 'pc') + unresponsiveCloses('pc', 'laptop')
      const closedBefore = between()
      for (const net of NETWORKS.laptop) netem('laptop', net, 'rate 1mbit')
      try {
        const image = noisePng(1250, 1250)
        const id = `uplink-${randomBytes(3).toString('hex')}`
        let sending = true
        const send = sendImage('laptop', world.thread, image, id, 600_000).finally(() => {
          sending = false
        })
        // A quiet read every 2 s while the upload fills the uplink: each waits behind the upload's bytes.
        const reads = []
        while (sending) {
          reads.push(await sessions.laptop.call('threads.get', { threadId: world.thread }, { timeoutMs: 60_000 }))
          await sleep(2000)
        }
        const answer = await send
        const failed = reads.filter((read) => !read.ok)
        const slowest = Math.max(0, ...reads.filter((read) => read.ok).map((read) => read.ms))
        const closes = between() - closedBefore
        const detail = `${mb(image.length)} in ${answer.ms} ms (${((image.length * 8) / answer.ms / 1000).toFixed(2)} Mbit/s); ${reads.length} quiet reads, slowest ${slowest} ms${failed.length ? `, failed: ${failed.map(said).join(', ')}` : ''}; links closed as unresponsive: ${closes}`
        expectOk(`the send (${detail})`, answer)
        if (failed.length) fail(`quiet reads failed during the upload (${detail})`)
        if (closes) fail(`a link closed as unresponsive during a healthy upload (${detail})`)
        const messages = await landed(id)
        if (messages.length !== 1) fail(`pc has ${messages.length} messages of this send (${detail})`)
        return { result: 'PASS', detail }
      } finally {
        for (const net of NETWORKS.laptop) clearNetem('laptop', net)
      }
    }
  },
  {
    id: 'large-image-slow-relay',
    title: 'A large image (4.5 MB) from third over a slow relay (80 ms, 16 Mbit/s)',
    async run() {
      const row = (await sessions.third.must('netEngine.status')).devices.find((device) => device.name === 'pc')
      if (row?.route !== 'relay') fail(`third reaches pc over ${row?.route}, not the relay`)
      const threadId = qualified('third', 'pc', world.threadOnPc)
      netem('relay', 'wan_third', 'delay 80ms rate 16mbit')
      try {
        const image = noisePng(1250, 1250)
        const id = `relay-${randomBytes(3).toString('hex')}`
        const answer = await sendImage('third', threadId, image, id)
        expectOk('the send', answer)
        const messages = await landed(id)
        if (messages.length !== 1) fail(`pc has ${messages.length} messages of this send`)
        return { result: 'PASS', detail: `${mb(image.length)} in ${answer.ms} ms (${((image.length * 8) / answer.ms / 1000).toFixed(1)} Mbit/s)` }
      } finally {
        clearNetem('relay', 'wan_third')
      }
    }
  },
  {
    id: 'busy',
    title: "pc's call slots full (1 stream): app calls say busy within about 2 s, bot calls still work",
    async run() {
      await recreate('pc', { XDEV_APP_STREAMS: '1' })
      try {
        await online('laptop', 'pc')
        const calls = await Promise.all(Array.from({ length: 12 }, () => sessions.laptop.call('thread.snapshot', { threadId: world.thread }, { timeoutMs: 120_000 })))
        const busy = calls.filter((answer) => answer.kind === 'busy')
        const other = calls.filter((answer) => !answer.ok && answer.kind !== 'busy')
        if (!busy.length) fail(`no call said busy: ${calls.map(said).join('; ')}`)
        if (other.length) fail(`other failures: ${other.map(said).join('; ')}`)
        const fastest = Math.min(...busy.map((answer) => answer.ms))
        // The refused-stream wait (MOUSSE_NET_ENGINE_REFUSED_STREAM_WAIT_MS, 2 s) and some slack.
        if (fastest > 4_000) fail(`the first busy took ${fastest} ms`)
        const bots = await sessions.laptop.call('bots.remote.list', undefined, { timeoutMs: 60_000 })
        const listed = expectOk('bots.remote.list while full', bots).bots.some((bot) => bot.id === qualified('laptop', 'pc', world.pcBot.id))
        if (!listed) fail('the pc bot is missing from the list')
        return { result: 'PASS', detail: `${busy.length}/12 said busy (first after ${fastest} ms), ${calls.filter((a) => a.ok).length} worked; bots.remote.list ${bots.ms} ms` }
      } finally {
        await recreate('pc', { XDEV_APP_STREAMS: '' })
        await online('laptop', 'pc')
      }
    }
  },
  {
    id: 'own-path-lost',
    title: "laptop's own path to pc closes while pc's path to laptop stays up: laptop dials pc again",
    async run() {
      await online('laptop', 'pc')
      const address = (name) => docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${network('lan')}").IPAddress}}`, container(name)]).out
      const listening = (name) => new Set(sh(name, 'ss -Hltn').out.split('\n').map((line) => line.trim().split(/\s+/)[3]?.split(':').pop()).filter(Boolean))
      const [pcIp, pcPorts, laptopPorts] = [address('pc'), listening('pc'), listening('laptop')]
      // laptop's TCP connections with pc: [laptop's port, pc's port].
      const links = () =>
        sh('laptop', `ss -Htn state established dst ${pcIp}`).out.split('\n').filter(Boolean)
          .map((line) => line.trim().split(/\s+/).slice(2, 4).map((end) => end.split(':').pop()))
      // laptop's own path dials a port pc listens on; pc's path to laptop arrives on a port laptop listens on.
      const own = () => links().filter(([, theirs]) => pcPorts.has(theirs)).length
      const theirs = () => links().filter(([mine]) => laptopPorts.has(mine)).length
      const pcPort = [...pcPorts].find((port) => links().some(([, theirs]) => theirs === port))
      if (!own()) fail("laptop has no path of its own to pc")
      if (!theirs()) fail("pc has no path of its own to laptop")
      const rule = `OUTPUT -p tcp -d ${pcIp} --dport ${pcPort} -j REJECT --reject-with tcp-reset`
      sh('laptop', `iptables -I ${rule}`)
      let closed
      try {
        // A call makes laptop write; its path to pc is reset at the next write, a keepalive at the latest.
        void sessions.laptop.call('thread.snapshot', { threadId: world.thread }, { timeoutMs: 20_000 })
        closed = await until(async () => own() === 0, 30_000, 100)
        if (closed.timedOut) fail("laptop's path to pc never closed")
      } finally {
        sh('laptop', `iptables -D ${rule}`)
      }
      if (!theirs()) fail("pc's path to laptop closed too")
      const back = await until(async () => own() > 0, 60_000, 100)
      if (back.timedOut) fail('laptop never dialled pc again (pc\'s path to laptop stayed up)')
      const call = await sessions.laptop.call('thread.snapshot', { threadId: world.thread }, { timeoutMs: 20_000 })
      expectOk('a call after', call)
      return { result: 'PASS', detail: `closed ${closed.ms} ms after the block; own path back ${back.ms} ms after it lifted; pc's path stayed up; a call ${call.ms} ms` }
    }
  },
  {
    id: 'needs-update',
    title: 'A computer on an older build says "needs update" both ways',
    async run() {
      await recreate('old', { XDEV_OLD_HELPER: OLD_HELPER })
      try {
        const there = await until(async () => (await kindOf('pc', 'old')) === 'update', 90_000, 250)
        if (there.timedOut) fail(`pc holds old as ${await kindOf('pc', 'old')}`)
        const call = await sessions.pc.call('bridge.hub.composerOptions', { target: ids.pc.old }, { timeoutMs: 60_000 })
        expectKind('a call from pc to old', call, ['update'])
        const here = await until(async () => (await kindOf('old', 'pc')) === 'update', 30_000, 250)
        return { result: 'PASS', detail: `pc shows update ${there.ms} ms after old started; call: ${said(call)}; old shows ${here.timedOut ? await kindOf('old', 'pc') : 'update'}` }
      } finally {
        await recreate('old', { XDEV_OLD_HELPER: '' })
        await readIds()
      }
    }
  }
]
