import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { withBuiltInAgents } from '../src/mms/run/testkit/harness'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { type AppletReference } from '../src/shared/applets'
import type { AppToolTurn } from '../src/mms/run/mcp/appTools/types'

const source = {
  schemaVersion: 1,
  title: 'Calculator',
  description: 'Illustrative values',
  html: '<main>Costs</main>',
  css: '',
  js: 'document.body.dataset.ready="true"'
}
const fence = (value: unknown) => '```mousse-applet\n' + JSON.stringify(value) + '\n```'
const homes: string[] = []
const services: MousseMainService[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.stop()
  vi.restoreAllMocks()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
async function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-applets-orchestrator-'))
  homes.push(home)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  withBuiltInAgents(main.providerInstances)
  services.push(main)
  await main.start()
  main.settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' } })
  const thread = main.threads.createThread('Applet conversation')
  return { home, main, thread }
}
const request = (main: MousseMainService, method: string, params: unknown) =>
  dispatchMethod({ mms: main, globalSequence: () => 0 }, method, params)
function reference(main: MousseMainService, threadId: string): AppletReference {
  const part = main.threads
    .loadThreadData(threadId)
    .messages.flatMap((message) => message.presentationParts ?? [])
    .find((part) => part.type === 'applet')
  expect(part?.type).toBe('applet')
  if (part?.type !== 'applet') throw new Error('No published applet')
  return part.reference
}
it('keeps interrupted native responses inert even when the complete fence was streamed', async () => {
  const { main, thread } = await fixture()
  const results: Array<string | undefined> = []
  const markTerminal = main.runEngine.markTerminal.bind(main.runEngine)
  vi.spyOn(main.runEngine, 'markTerminal').mockImplementation((...args: Parameters<typeof markTerminal>) => {
    results.push(args[3]?.resultText)
    return markTerminal(...args)
  })
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    input.onText(fence(source))
    expect(main.orchestrator.abortActiveTurn(thread.id)).toBe(true)
    return fence(source)
  })
  await main.orchestrator.send({ content: 'Illustrate costs', mode: 'agent' }, false, {
    threadId: thread.id
  })
  const messages = main.threads.loadThreadData(thread.id).messages
  expect(messages.some((message) => message.role === 'assistant' && message.incomplete)).toBe(true)
  expect(
    messages.every((message) => !message.presentationParts?.some((part) => part.type === 'applet'))
  ).toBe(true)
  expect(main.applets.list(thread.id)).toEqual([])
  // What a parent or `thread_wait` reads of the stopped run names the applet, not its source.
  expect(results.at(-1)).toBe('[Applet: Calculator]')
})

it('admits visible assistant references and denies user-crafted, hidden, cross-thread and cross-profile references', async () => {
  const { main, thread } = await fixture()
  const chart = 'https://pictures.example/chart.png'
  const shown = { ...source, html: `<main>Costs</main><img src="${chart}"><a href="https://pictures.example/unsubscribe">Stop</a>` }
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    input.onText(fence(shown))
    return fence(shown)
  })
  await main.orchestrator.send({ content: 'Illustrate costs', mode: 'agent' }, false, {
    threadId: thread.id
  })
  const ref = reference(main, thread.id)
  const params = { threadId: thread.id, appletId: ref.appletId, revisionId: ref.revisionId }
  // Its pictures from the web: only an address its own source shows as one is ever fetched.
  const file = join(main.homeDir, 'chart.png')
  writeFileSync(file, 'picture bytes')
  const fetched = vi.spyOn(main.webPictures, 'get').mockResolvedValue({ path: file, size: 13, mimeType: 'image/png' })
  expect(await request(main, 'applets.picture', { ...params, src: chart, offset: 8, length: 5 })).toEqual({
    mimeType: 'image/png', size: 13, offset: 8, data: Buffer.from('bytes').toString('base64')
  })
  for (const src of ['https://pictures.example/unsubscribe', `${chart}?typed=secret`, 'https://evil.example/x.png'])
    await expect(request(main, 'applets.picture', { ...params, src })).rejects.toThrow('no such picture')
  expect(fetched.mock.calls).toEqual([[{ kind: 'thread', id: thread.id }, chart]])
  expect(await request(main, 'applets.state.save', { ...params, state: { slider: 25 } })).toEqual({
    saved: true
  })
  expect(await request(main, 'applets.state.get', params)).toEqual({ state: { slider: 25 } })
  expect(await request(main, 'applets.export', { ...params, format: 'html' })).toEqual({
    content: expect.stringContaining('sandbox="allow-scripts"')
  })
  expect(await request(main, 'applets.export', { ...params, format: 'source' })).toEqual({
    content: expect.stringContaining('Calculator')
  })
  await expect(request(main, 'applets.get', { ...params, profileId: 'other' })).rejects.toThrow(
    'profile binding changed'
  )
  expect(await request(main, 'applets.get', { ...params, profileId: main.profileId })).toEqual(
    expect.objectContaining({ appletId: ref.appletId })
  )
  await expect(request(main, 'applets.get', { ...params, unexpected: true })).rejects.toThrow(
    'Unexpected'
  )
  const other = main.threads.createThread('Other conversation')
  await expect(request(main, 'applets.get', { ...params, threadId: other.id })).rejects.toThrow(
    'not available'
  )
  const host = main.getInstallationHost()!
  const profile = host.manager.create({ displayName: 'Other profile' })
  const personal = await main.getProfileServices(profile.id)
  await expect(
    dispatchMethod({ mms: personal, globalSequence: () => 0 }, 'applets.get', params)
  ).rejects.toThrow()
  main.threads.mutateThreadData(thread.id, (data) => ({
    messages: data.messages.map((message) =>
      message.presentationParts
        ? { ...message, hidden: true }
        : { ...message, presentationParts: [{ type: 'applet', reference: ref }] }
    )
  }))
  for (const method of [
    'applets.get',
    'applets.state.get',
    'applets.state.save',
    'applets.export',
    'applets.picture'
  ]) {
    await expect(
      request(main, method, {
        ...params,
        ...(method === 'applets.state.save' ? { state: {} } : {}),
        ...(method === 'applets.export' ? { format: 'html' } : {}),
        ...(method === 'applets.picture' ? { src: chart } : {})
      })
    ).rejects.toThrow('not available')
  }
})

it('a reply publishes up to ten applets, and the eleventh is refused with the number', async () => {
  const { main, thread } = await fixture()
  const orchestrator = main.orchestrator as unknown as { completeAppTurn: (turn: unknown, input: { onPublishApplet?: (value: unknown) => unknown }) => Promise<unknown> }
  const complete = orchestrator.completeAppTurn.bind(orchestrator)
  let publish: ((value: unknown) => unknown) | undefined
  vi.spyOn(orchestrator, 'completeAppTurn').mockImplementation(async (turn, input) => {
    publish = input.onPublishApplet
    return complete(turn, input)
  })
  const refusals: string[] = []
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    for (let index = 1; index <= 11; index += 1) {
      try { publish!({ ...source, title: `Calculator ${index}` }) } catch (error) { refusals.push((error as Error).message) }
    }
    input.onText('Eleven asked for')
    return 'Eleven asked for'
  })
  await main.orchestrator.send({ content: 'Make many', mode: 'agent' }, false, { threadId: thread.id })
  expect(refusals).toEqual(['A response holds at most 10 applets.'])
  const parts = main.threads.loadThreadData(thread.id).messages.flatMap((message) => message.presentationParts ?? [])
  expect(parts.filter((part) => part.type === 'applet')).toHaveLength(10)
})

it('forks applets with isolated state, survives source deletion, and serves side chats', async () => {
  const { main, thread } = await fixture()
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    input.onText(fence(source))
    return fence(source)
  })
  await main.orchestrator.send({ content: 'Illustrate costs', mode: 'agent' }, false, {
    threadId: thread.id
  })
  const ref = reference(main, thread.id)
  const sourceParams = { threadId: thread.id, appletId: ref.appletId, revisionId: ref.revisionId }
  await request(main, 'applets.state.save', { ...sourceParams, state: { slider: 42 } })

  const fork = await main.runEngine.forkThread({
    sourceThreadId: thread.id,
    clientRequestId: 'fork-applets-1'
  })
  const forkParams = { threadId: fork.threadId, appletId: ref.appletId, revisionId: ref.revisionId }

  expect(await request(main, 'applets.get', forkParams)).toMatchObject({
    threadId: fork.threadId,
    appletId: ref.appletId,
    revisionId: ref.revisionId
  })
  expect(await request(main, 'applets.state.get', forkParams)).toEqual({ state: { slider: 42 } })
  expect(await request(main, 'applets.state.save', { ...forkParams, state: { slider: 84 } })).toEqual({
    saved: true
  })
  expect(await request(main, 'applets.state.get', sourceParams)).toEqual({ state: { slider: 42 } })
  expect(await request(main, 'applets.export', { ...forkParams, format: 'html' })).toEqual({
    content: expect.stringContaining('sandbox="allow-scripts"')
  })
  expect(await request(main, 'applets.export', { ...forkParams, format: 'source' })).toEqual({
    content: expect.stringContaining('Calculator')
  })

  // Side chat also inherits and loads applets.
  const side = await main.runEngine.forkThread({
    sourceThreadId: thread.id,
    clientRequestId: 'side-chat-applets-1',
    sideChat: true
  })
  expect(
    await request(main, 'applets.get', {
      threadId: side.threadId,
      appletId: ref.appletId,
      revisionId: ref.revisionId
    })
  ).toMatchObject({ threadId: side.threadId, appletId: ref.appletId, revisionId: ref.revisionId })

  // Deleting the source thread leaves the fork's applets readable, exportable, and writable.
  const sourceDir = main.threads.getThreadDir(thread.id)
  await request(main, 'threads.archive', { threadId: thread.id, archived: true })
  await main.deleteThreadForGood(thread.id)
  await main.deletesSettled()
  expect(main.threads.lifecycleStore.require(thread.id).state).toBe('purged')
  rmSync(sourceDir, { recursive: true, force: true })
  expect(await request(main, 'applets.get', forkParams)).toMatchObject({ threadId: fork.threadId })
  expect(await request(main, 'applets.export', { ...forkParams, format: 'source' })).toEqual({
    content: expect.stringContaining('Calculator')
  })
  expect(await request(main, 'applets.state.save', { ...forkParams, state: { slider: 99 } })).toEqual({
    saved: true
  })
  expect(await request(main, 'applets.state.get', forkParams)).toEqual({ state: { slider: 99 } })
})

it('copies only applets published up to the forked run ordinal', async () => {
  const { main, thread } = await fixture()
  const second = { ...source, title: 'Second Applet', html: '<main>Two</main>' }
  let turn = 0
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    turn += 1
    const body = fence(turn === 1 ? source : second)
    input.onText(body)
    return body
  })
  await main.orchestrator.send({ content: 'First', mode: 'agent' }, false, { threadId: thread.id })
  await main.orchestrator.send({ content: 'Second', mode: 'agent' }, false, { threadId: thread.id })

  const refs = main.threads
    .loadThreadData(thread.id)
    .messages.flatMap((message) => message.presentationParts ?? [])
    .flatMap((part) => (part.type === 'applet' ? [part.reference] : []))
  expect(refs).toHaveLength(2)
  const [firstRef, secondRef] = refs

  const fork = await main.runEngine.forkThread({
    sourceThreadId: thread.id,
    atRunOrdinal: 1,
    clientRequestId: 'fork-run-1'
  })
  expect(main.applets.head(fork.threadId, firstRef.appletId)?.revisionId).toBe(firstRef.revisionId)
  expect(main.applets.head(fork.threadId, secondRef.appletId)).toBeUndefined()
  expect(() => main.applets.load(fork.threadId, secondRef.appletId, secondRef.revisionId)).toThrow()
})

it('lets a forked thread read_applet and revise an inherited applet with publish_applet without mutating the source', async () => {
  const { main, thread } = await fixture()
  let readResult: unknown
  let publishResult: unknown
  let turn = 0
  const orchestrator = main.orchestrator as unknown as {
    completeAppTurn: (
      turnArg: unknown,
      input: {
        onReadApplet?: (args: Record<string, unknown>) => unknown
        onPublishApplet?: (value: unknown) => unknown
      }
    ) => Promise<unknown>
  }
  const origComplete = orchestrator.completeAppTurn.bind(orchestrator)
  let capturedRead: ((args: Record<string, unknown>) => unknown) | undefined
  let capturedPublish: ((value: unknown) => unknown) | undefined
  vi.spyOn(orchestrator, 'completeAppTurn').mockImplementation(async (turnArg, input) => {
    capturedRead = input.onReadApplet
    capturedPublish = input.onPublishApplet
    return origComplete(turnArg, input)
  })
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    turn += 1
    if (turn === 1) {
      const body = fence(source)
      input.onText(body)
      return body
    }
    const target = reference(main, thread.id)
    readResult = capturedRead?.({ appletId: target.appletId, part: 'html' })
    publishResult = capturedPublish?.({
      appletId: target.appletId,
      expectedRevision: target.revisionId,
      title: 'Forked Calculator',
      edits: [{ part: 'html', old_str: 'Costs', new_str: 'Forked Costs' }]
    })
    input.onText('Updated applet')
    return 'Updated applet'
  })

  await main.orchestrator.send({ content: 'Create calculator', mode: 'agent' }, false, {
    threadId: thread.id
  })
  const origRef = reference(main, thread.id)
  const fork = await main.runEngine.forkThread({
    sourceThreadId: thread.id,
    clientRequestId: 'fork-revise-applet'
  })
  await main.orchestrator.send({ content: 'Update calculator', mode: 'agent' }, false, {
    threadId: fork.threadId
  })

  expect(readResult).toMatchObject({
    appletId: origRef.appletId,
    revisionId: origRef.revisionId,
    text: '<main>Costs</main>'
  })
  // Said as it is for the owner: under the reply, never "queued", which a bot passed on as "I can't see it yet".
  expect(publishResult).toEqual({ title: 'Forked Calculator', shows: 'right under this reply' })
  const forkHead = main.applets.head(fork.threadId, origRef.appletId)
  expect(forkHead?.revisionId).not.toBe(origRef.revisionId)
  expect(main.applets.load(fork.threadId, origRef.appletId, forkHead!.revisionId).source.html).toBe(
    '<main>Forked Costs</main>'
  )
  // Source thread's applet head and content remain untouched.
  expect(main.applets.head(thread.id, origRef.appletId)?.revisionId).toBe(origRef.revisionId)
  expect(main.applets.load(thread.id, origRef.appletId, origRef.revisionId).source.html).toBe(
    '<main>Costs</main>'
  )
})

it('lists the applets here with the one used last first, and shows what was saved in it', async () => {
  const { main, thread } = await fixture()
  const orchestrator = main.orchestrator as unknown as { completeAppTurn: (turn: unknown, input: Pick<AppToolTurn, 'onReadApplet' | 'onSeeApplet'>) => Promise<unknown> }
  const complete = orchestrator.completeAppTurn.bind(orchestrator)
  let tools: Pick<AppToolTurn, 'onReadApplet' | 'onSeeApplet'> = {}
  vi.spyOn(orchestrator, 'completeAppTurn').mockImplementation(async (turn, input) => { tools = input; return complete(turn, input) })
  const replies = [fence({ ...source, title: 'Sudoku', js: 'window.mousseApplet.saveState({})' }), fence({ ...source, title: 'Chart' })]
  let sudoku!: ReturnType<typeof reference>
  let listed: unknown
  let seen: unknown
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    const reply = replies.shift()
    if (!reply) {
      listed = tools.onReadApplet!({})
      seen = tools.onSeeApplet!({ part: 'screen' })
      expect(() => tools.onSeeApplet!({ part: 'screen', appletId: 'sudoku' })).toThrow(`"Sudoku" (${sudoku.appletId}), "Chart" (`)
    }
    input.onText(reply ?? 'You could put a 4 there.')
    return reply ?? 'You could put a 4 there.'
  })
  for (const content of ['Make a sudoku', 'Make a chart']) await main.orchestrator.send({ content, mode: 'agent' }, false, { threadId: thread.id })
  sudoku = reference(main, thread.id)
  expect(sudoku.title).toBe('Sudoku')
  await request(main, 'applets.state.save', { threadId: thread.id, appletId: sudoku.appletId, revisionId: sudoku.revisionId, state: { rows: ['53..7....'] } })
  await main.orchestrator.send({ content: 'I am stuck, help', mode: 'agent' }, false, { threadId: thread.id })
  expect(listed).toMatchObject({ applets: [{ title: 'Sudoku', revisionId: sudoku.revisionId, lastSaved: expect.any(String) }, { title: 'Chart' }], hint: expect.stringContaining('part "screen"') })
  expect(seen).toMatchObject({ threadId: thread.id, look: { appletId: sudoku.appletId, title: 'Sudoku', saves: true, saved: { state: { rows: ['53..7....'] } }, others: [{ title: 'Chart' }] } })
})
