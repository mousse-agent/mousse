import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { type AppletReference } from '../src/shared/applets'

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
  vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
    input.onText(fence(source))
    return fence(source)
  })
  await main.orchestrator.send({ content: 'Illustrate costs', mode: 'agent' }, false, {
    threadId: thread.id
  })
  const ref = reference(main, thread.id)
  const params = { threadId: thread.id, appletId: ref.appletId, revisionId: ref.revisionId }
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
    'applets.export'
  ]) {
    await expect(
      request(main, method, {
        ...params,
        ...(method === 'applets.state.save' ? { state: {} } : {}),
        ...(method === 'applets.export' ? { format: 'html' } : {})
      })
    ).rejects.toThrow('not available')
  }
})
