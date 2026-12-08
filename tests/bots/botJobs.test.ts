import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { getDefaultSettings } from '../../src/shared/settings'
/**
 * The ledger of work a bot hands to its owner's threads (docs/plans/bot-context.md §16): one row per job with who asked
 * and what, a notice turn in the bot's chat with a capped report and the thread's link when the thread finishes or
 * waits for a person (once per change), a line instead when the bot is paused, and the row still there days later.
 * The tools that open a job are in tests/run/botThreadTools.test.ts; the pack's ledger lines in
 * tests/bots/memory/botChatEpochPack.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { threadsActOf } from '../../src/mms/bots/activation/BotEngine'
import { endedLine, jobAskerOf, jobResultOf, jobStateOf, jobStep, jobStopCauseOf, resultLine, type JobThreadView } from '../../src/mms/bots/jobs'
import { BOT_JOB_LINE_CHARS, BOT_REPORT_MAX_CHARS, jobLine } from '../../src/shared/bots/personal/jobs'
import type { ChatMessage } from '../../src/shared/types'
import { MAX_BOT_MESSAGES_UNANSWERED_BY_OWNER } from '../../src/shared/bots/personal/botMessages'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

describe('a thread\'s standing as a job', () => {
  it.each([
    ['running', 'running'], ['queued', 'running'], ['paused', 'running'], ['subagents', 'running'],
    ['needs_input', 'needs_input'], ['on_hold', 'needs_input'],
    ['done', 'done'], ['failed', 'failed'], ['stopped', 'stopped'], ['gone', 'gone'],
    // Not started yet: the message has not begun a turn, so nothing changes.
    ['idle', undefined]
  ] as const)('%s → %s', (status, state) => {
    expect(jobStateOf(status as JobThreadView['status'])).toBe(state)
  })

  // Who stopped a job's thread, from how its last run ended. Only a Stop aimed at that thread is the owner's: a restart
  // (clean or after a crash), its launcher's Stop reaching it, or an agent's Stop never is.
  it.each([
    ['a Stop aimed at the thread', { status: 'interrupted', outcome: { interruptedBy: 'user' } }, 'owner'],
    ['a queued run that Stop cancelled', { status: 'cancelled', outcome: { interruptedBy: 'user' } }, 'owner'],
    ['its launcher\'s Stop', { status: 'interrupted', outcome: { interruptedBy: 'launcher' } }, 'launcher'],
    ['an agent\'s Stop', { status: 'interrupted', outcome: { interruptedBy: 'agent' } }, 'agent'],
    ['a restart someone asked for', { status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: 'requested' } }, 'requested_restart'],
    ['a crash', { status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: 'crash' } }, 'crash'],
    ['a full disk', { status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: 'storage_full' } }, 'disk_full'],
    ['a restart whose cause was not recorded', { status: 'interrupted', outcome: { interruptedBy: 'daemon_restart', restartCause: 'unknown' } }, 'restart'],
    ['a restart from before the record', { status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } }, 'restart'],
    ['a queued run a crash cancelled', { status: 'cancelled', outcome: { interruptedBy: 'daemon_restart', restartCause: 'crash' } }, 'crash'],
    ['a provider cut-off', { status: 'interrupted', outcome: { interruptedBy: 'provider' } }, undefined],
    ['an uncertain run', { status: 'uncertain', outcome: { interruptedBy: 'daemon_restart' } }, undefined],
    ['a run that finished', { status: 'completed', outcome: null }, undefined],
    ['no run', undefined, undefined]
  ] as const)('stopped by: %s', (_name, run, cause) => {
    expect(jobStopCauseOf(run)).toBe(cause)
  })

  it('the line of a stopped job with no answer says why it stopped; an answer or a setup failure comes first', () => {
    expect(endedLine({ stoppedBy: 'restart' })).toMatch(/Mousse restarted/)
    expect(endedLine({ stoppedBy: 'launcher' })).not.toMatch(/owner stopped/)
    expect(endedLine({ stoppedBy: 'restart', result: 'Halfway there.' })).toBe('Halfway there.')
    expect(endedLine({ stoppedBy: 'restart', setupFailure: { reason: 'The disk is full.', retryable: true } })).toBe('The disk is full.')
    expect(endedLine({})).toBeUndefined()
  })

  it('a notice for waiting or ending, a quiet move back to working, and nothing for no change', () => {
    expect(jobStep({ state: 'running' }, 'needs_input')).toEqual({ state: 'needs_input', notice: true })
    expect(jobStep({ state: 'needs_input' }, 'running')).toEqual({ state: 'running', notice: false })
    expect(jobStep({ state: 'running' }, 'done')).toEqual({ state: 'done', notice: true })
    expect(jobStep({ state: 'running' }, 'running')).toBeUndefined()
    expect(jobStep({ state: 'running' }, undefined)).toBeUndefined()
  })

  it.each([
    ['the owner\'s chat message', { lane: 'chat', idempotencyKey: 'chat:r1', trigger: { kind: 'manual', input: 'x' } }, 'Fix X in Y', { askedBy: 'owner', request: 'Do the thing' }],
    ['a schedule', { lane: 'run', idempotencyKey: 'sched:b:s:t', trigger: { kind: 'schedule', input: 'Nightly check' } }, undefined, { askedBy: 'schedule', request: 'Nightly check' }],
    ['another bot', { lane: 'chat', idempotencyKey: 'botmsg:m1', trigger: { kind: 'manual', input: 'Please look', fromBot: { botId: 'o', name: 'O' } } }, undefined, { askedBy: 'bot', request: 'Please look' }],
    ['a wake, its own', { lane: 'chat', idempotencyKey: 'wake:w1', trigger: { kind: 'manual', input: 'woke' } }, undefined, { askedBy: 'self', request: 'Do the thing' }]
  ] as const)('who asked, from %s', (_name, row, ownerText, expected) => {
    expect(jobAskerOf(row as never, ownerText, 'Do the thing')).toEqual(expected)
  })

  describe('what the owner asked: the part their thread was handed, or their whole message', () => {
    const chat = { lane: 'chat', idempotencyKey: 'chat:r1', trigger: { kind: 'manual', input: 'x' } } as never
    const long = `Fix the login page in Web, ${'then tidy the settings page and the docs, '.repeat(5)}and tell me.`

    it.each([
      // A message may ask for several things: each job names the part its thread was handed.
      ['a long message', long, 'Fix the login redirect in Web.', 'Fix the login redirect in Web.'],
      ['a short message of two things', 'Fix the login and the docs', 'Fix the login redirect in Web.', 'Fix the login redirect in Web.'],
      ['a message of two lines', 'Fix the login in Web\nUpdate the docs', 'Update the setup docs in Docs.', 'Update the setup docs in Docs.'],
      // Handed nothing to name: the whole message, every line of it, cut to the line.
      ['a long message, nothing handed', long, '  ', jobLine(long)],
      ['a message of two lines, nothing handed', 'Fix the login in Web\nUpdate the docs', '', 'Fix the login in Web Update the docs'],
      ['a message long only in its spacing, nothing handed', `Fix X in Y${' '.repeat(BOT_JOB_LINE_CHARS)}`, '', 'Fix X in Y']
    ])('%s', (_name, ownerText, sent, request) => {
      expect(jobAskerOf(chat, ownerText, sent)).toEqual({ askedBy: 'owner', request })
    })
  })
})

describe('a job\'s answer and its one line', () => {
  const row = (role: ChatMessage['role'], content: string, turnId?: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: `${role}:${content}`, role, content, timestamp: '', ...(turnId ? { turnId } : {}), ...extra })
  // An earlier turn r0 whose reply opens with words the new run's progress line repeats.
  const earlier = [row('user', 'Fix page A', 'r0'), row('assistant', 'Looking at the logs now. Fixed page A: the redirect was wrong.', 'r0')]

  it.each([
    // The run wrote a progress line, then its final reply (the one carrying its id): the final reply is the answer.
    ['a progress line, then the reply', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking at the logs now.'), row('assistant', 'Fixed page B.', 'r1')], 'Looking at the logs now.\n\nFixed page B.', 'Fixed page B.'],
    // The final reply carries no id: the last reply after the message that opened the run.
    ['a reply without the run\'s id', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking now.'), row('assistant', 'Fixed page B.')], undefined, 'Fixed page B.'],
    // Stopped after a progress line that opens the earlier turn's reply: its own line, never the earlier reply.
    ['a stopped run whose line opens an earlier reply', [...earlier, row('user', 'Fix page B', 'r1'), row('assistant', 'Looking at the logs now.'), row('system', 'Turn stopped.')], 'Looking at the logs now.', 'Looking at the logs now.'],
    // Stopped before it wrote anything: no answer, never the earlier turn's.
    ['a stopped run with no reply', [...earlier, row('user', 'Fix page B', 'r1'), row('system', 'Turn stopped.')], undefined, undefined],
    // The next run's messages are not this run's.
    ['a later run\'s reply', [row('user', 'Fix page B', 'r1'), row('user', 'And C', 'r2'), row('assistant', 'Fixed C.', 'r2')], undefined, undefined],
    // A run that left no message of its own: what it kept, or nothing; never the thread's last reply.
    ['no message of the run, a kept result', earlier, 'Fixed page B.', 'Fixed page B.'],
    ['no message of the run, nothing kept', earlier, '  ', undefined]
  ] as const)('the answer: %s', (_name, messages, recorded, answer) => {
    expect(jobResultOf(recorded, messages as readonly ChatMessage[], 'r1')).toBe(answer)
  })

  it('an applet in the reply reaches the answer as its name, never its source, even after 200 characters of prose', () => {
    const source = { schemaVersion: 1, title: 'Price chart', description: 'Prices.', html: '<main id="secret-markup"></main>', css: '', js: 'drawChart()' }
    const reply = `${'The prices over the year, as asked. '.repeat(8)}\n\n\u0060\u0060\u0060mousse-applet\n${JSON.stringify(source)}\n\u0060\u0060\u0060`
    const reference = { appletId: 'ap1', revisionId: 'rev1', sourceHash: 'h', title: 'Price chart', description: 'Prices.' }
    const published = row('assistant', reply, 'r1', { presentationParts: [{ type: 'text', text: reply.slice(0, reply.indexOf('\u0060')) }, { type: 'applet', reference }] })
    for (const message of [published, row('assistant', reply, 'r1')]) {
      const answer = jobResultOf('The prices over the year.', [row('user', 'Chart prices', 'r1'), message], 'r1')!
      expect(answer).toContain('The prices over the year, as asked.')
      expect(answer).toContain('[Applet: Price chart')
      expect(answer).not.toContain('mousse-applet')
      expect(answer).not.toContain('secret-markup')
      expect(answer).not.toContain('drawChart')
    }
  })

  it.each([
    ['the first line', 'Fixed the redirect.\nDetails.', 'Fixed the redirect.'],
    ['past blank lines', '\n  \nFixed the redirect.', 'Fixed the redirect.'],
    ['past a heading', '## Summary\n\nFixed the redirect.', 'Fixed the redirect.'],
    ['past rules and a code fence', '---\n* * *\n___\n```ts\nconst fixed = true\n```', 'const fixed = true'],
    ['past a setext underline', '=====\nFixed the redirect.', 'Fixed the redirect.'],
    // A heading's words when the answer has nothing else.
    ['only headings', '# Done\n\n## Nothing else', 'Done'],
    // Words that start with layout characters are words.
    ['an issue number', '#1873 is merged.', '#1873 is merged.'],
    ['a bold line', '**Fixed** the redirect.', '**Fixed** the redirect.'],
    ['a list item', '- Fixed the redirect.', '- Fixed the redirect.'],
    ['only headings, closed', '## Done ##', 'Done'],
    // Layout and nothing else: no line, never a delimiter for one.
    ['only a rule', '---', undefined],
    ['only rules', '***\n\n___\n===', undefined],
    ['only an empty code fence', '```\n```', undefined],
    ['only an empty fence with a language', '~~~ts\n~~~', undefined],
    ['only bare heading marks', '#\n##', undefined],
    ['a heading that is a rule', '## ---', undefined],
    ['nothing', '\n  \n', undefined],
    ['no answer', undefined, undefined]
  ])('the line: %s', (_name, result, line) => {
    expect(resultLine(result)).toBe(line)
  })

  it('the line is held to one ledger line', () => {
    expect(resultLine(`## Report\n${'word '.repeat(100)}`)).toBe(jobLine('word '.repeat(100)))
  })
})

describe('the ledger in the bot engine', () => {
  let f: BotFixture
  let botId: string
  const threads = new Map<string, JobThreadView>()
  const notices = (jobId: string) => f.store.get('SELECT notices FROM bot_jobs WHERE id = ?', jobId)?.notices
  const noticeTurns = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('job:'))

  beforeEach(async () => {
    f = botFixture()
    threads.clear()
    f.host.jobThread = (threadId) => threads.get(threadId)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Alpha', description: 'Help me with my work.', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())

  /** The owner asks in the chat; the turn hands the job to `threadId` as thread_create does, and ends. */
  async function handOff(text: string, threadId: string, clientRequestId: string, sent = 'Fix the login redirect in Web.') {
    await f.bots.service.chatSend({ botId, text, clientRequestId })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    const { jobId } = f.bots.openJob(botId, activation.id, { threadId, title: 'Fix the login page', project: 'Web', sent })
    threads.set(threadId, { status: 'running', title: 'Fix the login page' })
    await finish(f, payload, 'completed', { text: 'Started a thread for it.' })
    return jobId
  }

  it('"fix X in project Y" becomes a job; the thread\'s end is one notice turn with the capped report and link, and the row is still there days later', async () => {
    const jobId = await handOff('Fix the login page in project Web', 't1', 'm1')
    expect(f.store.job(jobId)).toMatchObject({ threadId: 't1', project: 'Web', askedBy: 'owner', request: 'Fix the login redirect in Web.', state: 'running' })
    // Still working: nothing to say.
    f.bots.checkJobs('t1')
    await flush()
    expect(noticeTurns()).toEqual([])

    const answer = `Fixed the login redirect.\n${'detail '.repeat(600)}`
    threads.set('t1', { status: 'done', title: 'Fix the login page', result: answer })
    f.bots.threadRunEnded('t1')
    await flush()
    const [turn, ...more] = noticeTurns()
    expect(more).toEqual([])
    expect(turn).toMatchObject({ lane: 'chat' })
    // The turn may act on the owner's threads (#1359).
    expect(threadsActOf(turn!)).toBe(true)
    const input = (turn!.trigger as { input: string }).input
    expect(input).toContain('mousse://thread/t1')
    expect(input).toContain('Who asked: your owner.')
    expect(input).toContain('Fix the login redirect in Web.')
    // One Mousse block about this thread that may end with no reply; the thread's words are quoted inside it.
    expect(input.startsWith('<mousse_notice kind="job_update" reply="if-needed" ref="t1">\n')).toBe(true)
    expect(input.endsWith('\n</mousse_notice>')).toBe(true)
    expect(input).toContain('<quoted from="its answer">\nFixed the login redirect.')
    // The answer is held to the report cap, with where to read the rest.
    expect(input).toMatch(new RegExp(`cut at ${BOT_REPORT_MAX_CHARS.toLocaleString('en-US')} characters: read the rest with thread_read`))
    expect(input.length).toBeLessThan(BOT_REPORT_MAX_CHARS + 1_500)
    // The owner sees nothing of the notice itself: only what the bot says about it.
    expect(chatOf(f, botId).some((message) => message.text.includes('"Fix the login page" finished'))).toBe(false)
    expect(f.store.job(jobId)).toMatchObject({ state: 'done', line: 'Fixed the login redirect.', endedAt: expect.any(String) })
    expect(notices(jobId)).toBe(1)

    // The same end seen again (a restart, the upkeep pass) says nothing more.
    f.bots.threadRunEnded('t1')
    f.bots.checkJobs('t1')
    await flush()
    expect(noticeTurns()).toHaveLength(1)

    // Three days later the ledger still names the thread that did it.
    f.clock.now += 3 * 24 * 60 * 60 * 1000
    expect(f.store.recentJobs(botId, 6)).toEqual([expect.objectContaining({ id: jobId, threadId: 't1', state: 'done', line: 'Fixed the login redirect.' })])
  })

  // 1 Dec 2026: three jobs stopped by a restart (and before that by their launcher's Stop) were told to the bot as
  // "stopped", and it told the owner they had stopped them. The notice and the ledger line now say who or what did.
  it.each([
    ['owner', /\(stopped: your owner stopped it\)/],
    ['requested_restart', /\(stopped: Mousse was restarted \(the app quit, updated or was asked to stop\) and cut its turn off; nobody stopped it\)/],
    ['crash', /\(stopped: Mousse crashed and cut its turn off; nobody stopped it\)/],
    ['disk_full', /\(stopped: Mousse stopped because the disk was full and cut its turn off; nobody stopped it\)/],
    ['restart', /\(stopped: Mousse restarted and cut its turn off \(why was not recorded\); nobody stopped it\)/],
    ['launcher', /\(stopped: the turn that started it was stopped, which stopped it too; nobody stopped this thread itself\)/],
    ['agent', /\(stopped: an agent stopped it, not your owner\)/]
  ] as const)('a job stopped by %s: its notice and its ledger line say so', async (cause, said) => {
    const jobId = await handOff('Fix the login page in project Web', 't1', 'm1')
    threads.set('t1', { status: 'stopped', title: 'Fix the login page', stoppedBy: cause })
    f.bots.threadRunEnded('t1')
    await flush()
    const input = (noticeTurns()[0]!.trigger as { input: string }).input
    expect(input).toMatch(said)
    if (cause !== 'owner') expect(input).not.toMatch(/your owner stopped it/)
    expect(f.store.job(jobId)).toMatchObject({ state: 'stopped', line: expect.stringMatching(/^Stopped: /) })
  })

  // A chat turn's Stop: the bot's chat thread launched every job it ever handed off, so the Stop names the jobs that
  // turn started itself, and the bot's other jobs go on.
  it('the owner\'s Stop of a chat turn reaches only the jobs that turn handed off', async () => {
    const stops: Array<{ threadId: string; onlyLaunched?: readonly string[]; launchedSince?: string }> = []
    f.host.stopThread = (threadId, opts) => { stops.push({ threadId, ...opts }) }
    await handOff('Fix the login page in project Web', 't-earlier', 'm1')
    await f.bots.service.chatSend({ botId, text: 'Open bot threads in a side panel', clientRequestId: 'm2' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    f.bots.openJob(botId, activation.id, { threadId: 't-own', title: 'Side panel', project: 'Web', sent: 'Open bot threads in a side panel.' })
    await f.bots.service.chatStop(botId)
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    // Its recorded jobs, and any launch since the turn began whose job is not recorded yet.
    expect(stops).toEqual([{ threadId: activation.threadId, onlyLaunched: ['t-own'], launchedSince: activation.createdAt }])
  })

  it('a long message names on its job what that thread was handed; the ledger line skips the answer\'s heading', async () => {
    const jobId = await handOff(`Fix the login page in project Web, ${'then tidy the settings page and the docs, '.repeat(5)}and tell me.`, 't9', 'm9')
    // handOff hands the thread "Fix the login redirect in Web."
    expect(f.store.job(jobId)).toMatchObject({ askedBy: 'owner', request: 'Fix the login redirect in Web.' })
    threads.set('t9', { status: 'done', title: 'Fix the login page', result: '## Summary\n\n---\nFixed the login redirect.\nDetails below.' })
    f.bots.threadRunEnded('t9')
    await flush()
    expect(f.store.job(jobId)).toMatchObject({ state: 'done', line: 'Fixed the login redirect.' })
  })

  it('one message of two lines handed to two threads: each job, and its notice, names the part its thread was handed', async () => {
    await f.bots.service.chatSend({ botId, text: 'Fix the login page in Web.\nUpdate the setup docs too.', clientRequestId: 'm10' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload } = await start(f, activation.id)
    const login = f.bots.openJob(botId, activation.id, { threadId: 't10', title: 'Fix the login page', project: 'Web', sent: 'Fix the login redirect in Web.' }).jobId
    const docs = f.bots.openJob(botId, activation.id, { threadId: 't11', title: 'Update the docs', project: 'Docs', sent: 'Update the setup guide in Docs.' }).jobId
    threads.set('t10', { status: 'running', title: 'Fix the login page' })
    threads.set('t11', { status: 'running', title: 'Update the docs' })
    await finish(f, payload, 'completed', { text: 'Started two threads.' })

    expect(f.store.job(login)).toMatchObject({ askedBy: 'owner', request: 'Fix the login redirect in Web.' })
    expect(f.store.job(docs)).toMatchObject({ askedBy: 'owner', request: 'Update the setup guide in Docs.' })

    threads.set('t11', { status: 'done', title: 'Update the docs', result: 'Updated the setup guide.' })
    f.bots.threadRunEnded('t11')
    await flush()
    const [turn, ...more] = noticeTurns()
    expect(more).toEqual([])
    const input = (turn!.trigger as { input: string }).input
    expect(input).toContain('<quoted from="the request">\nUpdate the setup guide in Docs.\n</quoted>')
    expect(input).not.toContain('Fix the login redirect in Web.')
    expect(input).not.toContain('Fix the login page in Web.')
  })

  it('a thread waiting for a person is a notice; an answer moves it back quietly; its end is a second notice', async () => {
    const jobId = await handOff('Update the docs in project Web', 't2', 'm2')
    threads.set('t2', { status: 'needs_input', title: 'Fix the login page' })
    f.bots.checkJobs('t2')
    await flush()
    expect(noticeTurns()).toHaveLength(1)
    expect((noticeTurns()[0]!.trigger as { input: string }).input).toMatch(/waits for a person[\s\S]*mousse:\/\/thread\/t2/)
    expect(f.store.job(jobId)).toMatchObject({ state: 'needs_input' })
    expect(notices(jobId)).toBe(1)

    threads.set('t2', { status: 'running', title: 'Fix the login page' })
    f.bots.checkJobs('t2')
    await flush()
    expect(noticeTurns()).toHaveLength(1)
    expect(f.store.job(jobId)).toMatchObject({ state: 'running' })
    expect(notices(jobId)).toBe(1)

    threads.set('t2', { status: 'failed', title: 'Fix the login page' })
    f.bots.threadRunEnded('t2')
    await flush()
    expect(noticeTurns()).toHaveLength(2)
    expect(f.store.job(jobId)).toMatchObject({ state: 'failed' })
    expect(notices(jobId)).toBe(2)
  })

  describe('a thread whose worktree could not be set up: one failed notice with why, however the ledger hears of it', () => {
    const failure = { reason: 'Couldn\'t make the thread\'s worktree.', detail: 'fatal: \'C:/w/t\' already exists', retryable: true }
    const failedNotice = (jobId: string) => {
      const turns = noticeTurns()
      expect(turns).toHaveLength(1)
      const input = (turns[0]!.trigger as { input: string }).input
      expect(input).toContain('did not start: its worktree could not be set up')
      expect(input).toContain(`<quoted from="why it did not start">\n${failure.reason}`)
      expect(input).toContain('already exists')
      expect(input).toContain('Retry button')
      // The ledger keeps why as the job's line: Mousse's plain reason, not Git's output.
      expect(f.store.job(jobId)).toMatchObject({ state: 'failed', endedAt: expect.any(String), line: failure.reason })
      expect(notices(jobId)).toBe(1)
    }

    it('told by thread_create, even after a Retry started a newer run; the run\'s end seen later says nothing more', async () => {
      const jobId = await handOff('Fix the login page in project Web', 't6', 'm6')
      // The owner pressed Retry before the ledger read the thread: it works again on a newer run.
      threads.set('t6', { status: 'running', title: 'Fix the login page' })
      f.bots.jobSetupFailed(botId, jobId, failure)
      await flush()
      failedNotice(jobId)
      threads.set('t6', { status: 'failed', title: 'Fix the login page', setupFailure: failure })
      f.bots.threadRunEnded('t6')
      f.bots.jobSetupFailed(botId, jobId, failure)
      await flush()
      expect(noticeTurns()).toHaveLength(1)
    })

    it('seen when the run ended (thread_create\'s reply was lost, or the app restarted); thread_create\'s word after it says nothing more', async () => {
      const jobId = await handOff('Fix the login page in project Web', 't7', 'm7')
      threads.set('t7', { status: 'failed', title: 'Fix the login page', setupFailure: failure })
      f.bots.threadRunEnded('t7')
      await flush()
      failedNotice(jobId)
      f.bots.jobSetupFailed(botId, jobId, failure)
      await flush()
      expect(noticeTurns()).toHaveLength(1)
    })

    it('a paused bot is told why in its line with the link, whichever way the ledger hears of it, once', async () => {
      const settings = getDefaultSettings(); settings.experimental.botAsksFirstOff = false
      f.host.settings = { get: () => settings } as never
      const told = await handOff('Fix the login page in project Web', 't9', 'm9')
      const read = await handOff('Fix the signup page in project Web', 't10', 'm10')
      await f.bots.service.pause(botId)
      f.bots.jobSetupFailed(botId, told, failure)
      threads.set('t10', { status: 'failed', title: 'Fix the signup page', setupFailure: failure })
      f.bots.threadRunEnded('t10')
      f.bots.jobSetupFailed(botId, told, failure)
      f.bots.jobSetupFailed(botId, read, failure)
      await flush()
      expect(noticeTurns()).toEqual([])
      for (const [jobId, threadId] of [[told, 't9'], [read, 't10']]) {
        const reports = chatOf(f, botId).filter((message) => message.kind === 'run_report' && message.text.includes(`mousse://thread/${threadId}`))
        expect(reports.map((message) => message.text)).toEqual([expect.stringContaining(`failed: mousse://thread/${threadId}. ${failure.reason} I didn't follow up on this: I'm paused.`)])
        expect(f.store.job(jobId)).toMatchObject({ state: 'failed', line: failure.reason })
        expect(notices(jobId)).toBe(1)
      }
    })

    it('another bot\'s job is left as it is', async () => {
      const jobId = await handOff('Fix the login page in project Web', 't8', 'm8')
      f.bots.jobSetupFailed('another-bot', jobId, failure)
      await flush()
      expect(noticeTurns()).toEqual([])
      expect(f.store.job(jobId)).toMatchObject({ state: 'running' })
    })
  })

  it('a second message to a thread still on the job joins it; a paused bot is told in a line with the link, and no turn starts', async () => {
    const jobId = await handOff('Fix the login page in project Web', 't3', 'm3')
    expect(f.bots.openJob(botId, f.store.listActivations(botId).at(-1)!.id, { threadId: 't3', title: 'Fix the login page', sent: 'Also the logout.' }).jobId).toBe(jobId)

    const settings = getDefaultSettings(); settings.experimental.botAsksFirstOff = false
    f.host.settings = { get: () => settings } as never
    await f.bots.service.pause(botId)
    threads.set('t3', { status: 'done', title: 'Fix the login page', result: 'Done.' })
    f.bots.threadRunEnded('t3')
    await flush()
    expect(noticeTurns()).toEqual([])
    const report = chatOf(f, botId).find((message) => message.kind === 'run_report' && message.text.includes('mousse://thread/t3'))
    expect(report?.text).toMatch(/^"Fix the login page" finished: mousse:\/\/thread\/t3\. I didn't follow up on this: I'm paused\./)
    expect(f.store.job(jobId)).toMatchObject({ state: 'done' })
    expect(notices(jobId)).toBe(1)
    expect(report?.action).toBeUndefined()
    expect(report?.ask).toBeUndefined()
    const list = remoteBotMethods({ bots: () => f.bots.service }).find(method => method.method === 'bots.chat.list')!
    const page = await list.handle(list.validate!({ botId }), { caller: { node: 'phone', user: 'owner' } } as never) as any
    const remote = page.messages.find((message: any) => message.id === report!.id)
    expect(remote).toMatchObject({ kind: 'run_report', text: report!.text })
    expect(remote.action).toBeUndefined()
    expect(remote.text).toContain('mousse://thread/t3')
  })

  it('a thread the bot started that works again after its job ended (the owner said go in it) reaches the bot again when it ends', async () => {
    const jobId = await handOff('Fix the login page in project Web', 't4', 'm4')
    threads.set('t4', { status: 'done', title: 'Fix the login page', result: 'Ready to open the PR. Say go.' })
    f.bots.threadRunEnded('t4')
    await flush()
    expect(noticeTurns()).toHaveLength(1)
    const home = f.store.registry(botId)!.homeThreadId!

    // Ended and seen again: nothing opens.
    f.bots.launchedThreadChanged(home, 't4')
    expect(f.store.openJobsOn('t4')).toEqual([])

    // The owner says go in the thread: it works again, with no job of the bot's open there.
    threads.set('t4', { status: 'running', title: 'Fix the login page' })
    f.bots.launchedThreadChanged(home, 't4')
    const [followUp, ...more] = f.store.openJobsOn('t4')
    expect(more).toEqual([])
    expect(followUp).toMatchObject({ botId, askedBy: 'owner', state: 'running', request: 'More work after "Fix the login redirect in Web."' })
    expect(followUp!.id).not.toBe(jobId)
    // Seen again while it works: still the one follow-up.
    f.bots.launchedThreadChanged(home, 't4')
    expect(f.store.openJobsOn('t4')).toHaveLength(1)

    threads.set('t4', { status: 'done', title: 'Fix the login page', result: 'Opened PR #12.' })
    f.bots.threadRunEnded('t4')
    await flush()
    const turns = noticeTurns()
    expect(turns).toHaveLength(2)
    const followUpTurn = turns.find((row) => row.idempotencyKey.startsWith(`job:${followUp!.id}:`))
    expect((followUpTurn!.trigger as { input: string }).input).toContain('Opened PR #12.')
    expect(f.store.job(followUp!.id)).toMatchObject({ state: 'done', line: 'Opened PR #12.' })

    // It works again: the next follow-up keeps the first request's line, never quoting it twice.
    threads.set('t4', { status: 'running', title: 'Fix the login page' })
    f.bots.launchedThreadChanged(home, 't4')
    expect(f.store.openJobsOn('t4')).toMatchObject([{ request: 'More work after "Fix the login redirect in Web."' }])
  })

  it('a message the bot sends to a thread whose follow-up is open takes the follow-up over: its turn, request and asker', async () => {
    await handOff('Fix the login page in project Web', 't5', 'm5')
    threads.set('t5', { status: 'done', title: 'Fix the login page' })
    f.bots.threadRunEnded('t5')
    await flush()
    threads.set('t5', { status: 'running', title: 'Fix the login page' })
    f.bots.launchedThreadChanged(f.store.registry(botId)!.homeThreadId!, 't5')
    const [followUp] = f.store.openJobsOn('t5')
    const turn = noticeTurns()[0]!
    expect(f.bots.openJob(botId, turn.id, { threadId: 't5', title: 'Fix the login page', sent: 'Open the PR now.' }).jobId).toBe(followUp!.id)
    expect(f.store.job(followUp!.id)).toMatchObject({ activationId: turn.id, askedBy: 'self', request: 'Open the PR now.' })
  })

  it('a thread\'s message while it works (message_parent) is one notice turn that wakes the bot; a retry replays, and the chain limit refuses', async () => {
    const messageTurns = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('threadmsg:'))
    const send = (message: string, requestKey: string) => f.bots.threadMessage(botId, 't6', { message, title: 'Fix the login page', requestKey })
    expect(await send('Which branch should I base the fix on?', 'k1')).toEqual({ bot: 'Alpha', replayed: false })
    await flush()
    const [turn] = messageTurns()
    // The idle bot woke for it, in a chat turn that may act on the owner's threads to answer.
    expect(turn).toMatchObject({ lane: 'chat', status: 'running' })
    expect(threadsActOf(turn!)).toBe(true)
    const input = (turn!.trigger as { input: string }).input
    expect(input.startsWith('<mousse_notice kind="thread_message" reply="if-needed" ref="t6">\n')).toBe(true)
    expect(input).toContain('mousse://thread/t6')
    expect(input).toContain('<quoted from="its message">\nWhich branch should I base the fix on?\n</quoted>')
    // It reaches the bot alone: the owner sees none of the thread's words, yet its row counts for the flood guard.
    const shown = () => chatOf(f, botId).filter((message) => message.text.includes('Which branch'))
    expect(shown()).toEqual([])
    expect(f.store.chatRowsAfter(botId, 'bm_wake_threadmsg_t6_', 0)).toBe(1)

    // A retry of the same request: the same turn, nothing kept again.
    expect(await send('Which branch should I base the fix on?', 'k1')).toEqual({ bot: 'Alpha', replayed: true })
    expect(messageTurns()).toHaveLength(1)
    expect(f.store.chatRowsAfter(botId, 'bm_wake_threadmsg_t6_', 0)).toBe(1)

    // While the bot answers, more wait.
    await send('Also: the tests need a database.', 'k2')
    // Past the messages a thread may send in an hour since the owner last wrote, it is refused too; an hour on, it may
    // send again, so a thread that messages a bot now and then never runs out.
    for (let n = 3; n <= MAX_BOT_MESSAGES_UNANSWERED_BY_OWNER; n += 1) await send(`Finding ${n}`, `k${n + 1}`)
    await expect(send('One too many', 'k-over')).rejects.toMatchObject({ code: 'agent_hops_exceeded' })
    expect(messageTurns()).toHaveLength(MAX_BOT_MESSAGES_UNANSWERED_BY_OWNER)
    f.clock.now += 61 * 60_000
    expect(await send('An hour later.', 'k-later')).toEqual({ bot: 'Alpha', replayed: false })

    // A paused bot reads no messages: the thread is told, and no turn starts.
    const settings = getDefaultSettings(); settings.experimental.botAsksFirstOff = false
    f.host.settings = { get: () => settings } as never
    await f.bots.service.pause(botId)
    await expect(f.bots.threadMessage(botId, 't7', { message: 'Hello?', title: 'Other', requestKey: 'p1' })).rejects.toMatchObject({ code: 'bot_paused' })
    expect(messageTurns()).toHaveLength(MAX_BOT_MESSAGES_UNANSWERED_BY_OWNER + 1)
  })

  it('a message from a thread whose person tagged the bot (thread_send to bot:<id>) says so, not that the bot started it', async () => {
    expect(await f.bots.threadMessage(botId, 't8', { message: 'Please review PR 12.', title: 'Desk', requestKey: 'k1', tagged: true })).toEqual({ bot: 'Alpha', replayed: false })
    await flush()
    const turn = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('threadmsg:t8:'))!
    const input = (turn.trigger as { input: string }).input
    expect(input).toContain("The agent of one of your owner's threads sent you this message")
    expect(input).not.toContain('A thread you started')
    expect(input).toContain('<quoted from="its message">\nPlease review PR 12.\n</quoted>')
    expect(chatOf(f, botId)).toContainEqual(expect.objectContaining({ text: 'Please review PR 12.', fromThread: { threadId: 't8', title: 'Desk' } }))
    // No job: the bot did not start this thread, so it is not told when it finishes.
    expect(f.store.openJobsOn('t8')).toEqual([])
  })

  it('a tagged message whose turn a person on another computer wrote goes only when that computer reaches the bot, held to its limit', async () => {
    const STUDIO = 'nod_00000000000000000000000002'
    const levels = new Map<string, 'off' | 'use' | 'full'>()
    const limits = new Map<string, 'ask' | 'accept_edits' | null>()
    f.host.deviceLevel = (node) => levels.get(node)
    f.host.deviceLimit = (_botId, node) => limits.get(node)
    const tell = (requestKey: string) => f.bots.threadMessage(botId, 't9', { message: 'Please review PR 12.', title: 'Desk', requestKey, tagged: true, from: [STUDIO] })
    const turns = () => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('threadmsg:t9:'))

    // Bot level Off there, the bot's Devices leaving it out (null), or nothing readable: refused, and nothing is kept.
    levels.set(STUDIO, 'off')
    await expect(tell('k1')).rejects.toMatchObject({ code: 'bots_off_there' })
    levels.set(STUDIO, 'use')
    limits.set(STUDIO, null)
    await expect(tell('k1')).rejects.toMatchObject({ code: 'bot_not_shared' })
    levels.delete(STUDIO)
    limits.set(STUDIO, 'accept_edits')
    await expect(tell('k1')).rejects.toMatchObject({ code: 'bot_not_shared' })
    expect(turns()).toEqual([])
    expect(chatOf(f, botId).filter((row) => row.text.includes('Desk'))).toEqual([])

    levels.set(STUDIO, 'use')
    limits.set(STUDIO, 'ask')
    expect(await tell('k1')).toEqual({ bot: 'Alpha', replayed: false })
    await flush()
    expect(turns()).toHaveLength(1)
    expect(turns()[0]!.trigger).toMatchObject({ owner: { limit: 'ask', node: STUDIO } })
  })

  it('withdraws a queued tagged message when any required device loses access', async () => {
    const studio = 'nod_00000000000000000000000002'
    const laptop = 'nod_00000000000000000000000003'
    f.host.deviceLevel = () => 'use'
    f.host.deviceLimit = (_botId, node) => node === studio ? 'ask' : 'accept_edits'
    const busy = await f.bots.enqueueChat(botId, 'wake:busy', 'Earlier notice')
    const { payload } = await start(f, busy.id)
    await f.bots.threadMessage(botId, 't9', { message: 'Please follow up.', title: 'Desk', requestKey: 'k2', tagged: true, from: [studio, laptop] })
    await f.bots.threadMessage(botId, 't9', { message: 'Also check the tests.', title: 'Desk', requestKey: 'k3', tagged: true, from: [studio, laptop] })
    const queued = f.store.laneActivations(botId, 'chat', ['queued'])
    expect(queued.map((row) => row.idempotencyKey)).toEqual(['threadmsg:t9:k2', 'threadmsg:t9:k3'])

    expect(await f.bots.service.withdrawQueued((_botId, node) => node === laptop)).toBe(2)
    await finish(f, payload)
    for (const row of queued) {
      expect(f.store.activation(row.id)?.status).toBe('cancelled')
      expect(f.store.lastMainDispatch(row.id)).toBeUndefined()
    }
  })
})

describe('wake-ups and thread notices stay out of the chat', () => {
  let f: BotFixture
  let botId: string

  async function setUp() {
    f = botFixture()
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
  }
  afterEach(() => f.close())

  it('shows a tagged thread’s message without telling the owner or showing the bot typing', async () => {
    await setUp()
    const events: unknown[] = []
    f.bots.events.on('activity', (event) => events.push(event))
    const emitted: unknown[] = []
    f.bots.events.on('message', (event) => emitted.push(event))
    f.bots.events.on('tell', (event) => emitted.push(event))
    await f.bots.threadMessage(botId, 't1', { message: 'Which branch?', title: 'Fix the login page', requestKey: 'k1', tagged: true })
    await flush()
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(turn.idempotencyKey.startsWith('threadmsg:')).toBe(true)
    const { payload } = await start(f, turn.id)
    f.bots.publishActivity({ botId, activationId: turn.id, chip: { icon: 'search', text: 'searching the web', live: true } })
    const summary = f.bots.service.get(botId).summary
    expect(summary.chat).toBeUndefined()
    expect(summary.state).not.toBe('working')
    expect(summary.stateText).not.toBe('Working…')
    expect(f.bots.service.chatList(botId).live).toBeUndefined()
    expect(events).toEqual([])
    expect(emitted).toMatchObject([{ message: { text: 'Which branch?', fromThread: { threadId: 't1', title: 'Fix the login page' } } }])
    // What the bot then says posts as any reply.
    await finish(f, payload, 'completed', { text: 'Base it on master.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'bot', text: 'Base it on master.' })
    expect(chatOf(f, botId).at(-1)?.fromThread).toBeUndefined()
  })

  it('lines older versions posted for wake-ups and thread notices no longer show, nor count as unread', async () => {
    await setUp()
    const shown = chatOf(f, botId).length
    const unread = f.store.unread(botId, 0)
    f.store.db.transaction(() => {
      f.bots.chat.post({ id: 'bm_wake_w1', botId, author: 'bot', kind: 'notice', text: 'Following up', lane: 'chat' })
      f.bots.chat.post({ id: 'bm_wake_job_j1_a1', botId, author: 'bot', kind: 'notice', text: '"Part 1" finished', lane: 'chat' })
      f.bots.chat.post({ id: 'bm_wake_threadmsg_t1_a1', botId, author: 'bot', kind: 'notice', text: '"Part 1" sent you a message', lane: 'chat' })
    })
    expect(chatOf(f, botId)).toHaveLength(shown)
    expect(f.store.unread(botId, 0)).toBe(unread)
  })
})

describe('the ledger in bots.db', () => {
  let f: BotFixture
  beforeEach(() => { f = botFixture() })
  afterEach(() => f.close())
  const open = (id: string, botId = 'b', threadId = 't') => f.store.openJob({ id, botId, activationId: 'a', threadId, title: 'T', request: 'R', askedBy: 'owner' })

  it('a move from a state the job left is refused, so two passes give one notice; an end keeps its time', () => {
    open('j1')
    expect(f.store.moveJob('j1', 'running', 'done', { line: 'ok', notice: true })).toBe(true)
    expect(f.store.moveJob('j1', 'running', 'done', { notice: true })).toBe(false)
    expect(f.store.job('j1')).toMatchObject({ state: 'done', line: 'ok', endedAt: expect.any(String) })
    expect(f.store.openJobsOn('t')).toEqual([])
    // An ended job leaves the thread free for the next one.
    expect(open('j2').id).toBe('j2')
  })

  it('newest first, only those changed since a time, and the purge takes a deleted bot\'s rows', () => {
    open('j1', 'b', 't1')
    const first = f.store.job('j1')!.updatedAt
    f.clock.now += 1_000
    open('j2', 'b', 't2')
    open('j3', 'other', 't3')
    expect(f.store.recentJobs('b', 6).map((job) => job.id)).toEqual(['j2', 'j1'])
    expect(f.store.recentJobs('b', 6, first).map((job) => job.id)).toEqual(['j2'])
    f.store.deleteBotRows('b')
    expect(f.store.recentJobs('b', 6)).toEqual([])
    expect(f.store.job('j3')).toBeDefined()
  })
})
