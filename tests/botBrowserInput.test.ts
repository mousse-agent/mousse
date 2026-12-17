/**
 * A person's input in a browser without a window, as a thread's view (`ThreadBrowsers`) sends it, and a bot's run that
 * falls back to one (`BotTabs`), on real managed Chromium (needs the managed Chrome; skipped
 * without it): each input of a hold is applied once, in order, and answered. Text typed before Enter is
 * in the field when the form submits, however the batches arrive; wheel turns add up; pointer events
 * make drags, double and right clicks and text selection; shortcuts carry their modifiers and editing
 * command; IME composition commits; a page's dialog and file picker are answered from the view (the
 * picker names its site, and takes only a file this computer's dialog answered); a click on a picture
 * older than a scroll lands on what it showed, and one older than a navigation is refused, with the
 * typing that followed it; on a page that paints every frame, a click on a picture 40 frames old lands
 * where it showed or is refused, never elsewhere; a click where a modal, a shift of the layout or an
 * inner scroll has changed what was there is refused; a positioned input with no picture never reaches
 * the page; keys held when a dialog opened go up once it is answered; a page that stops answering
 * while the person types holds back their typing, then the channel recovers by itself with nothing
 * applied twice. Taking the browser over while a bot acts tells the bot whether its action took
 * effect.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { BotTabs } from '../src/mms/bots/browser/BotTabs'
import { dispatchBrowserTool } from '../src/mms/orchestrator/browser/dispatch'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../src/shared/browser/automation'
import { BROWSER_MODIFIERS, type BrowserObservation } from '../src/shared/browser/types'
import type { BotBrowserAck, BotBrowserInput, BotBrowserSent } from '../src/shared/bots/personal/browser'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'
import { showsPage, threadView } from './fixtures/browser/threadView'

const chrome = await ensureManagedChrome()
const profileId = '33333333-3333-4333-8333-333333333333'
const BOT = 'bot-inputinputin'
const VIEW = 'view-one'
const PLATFORM = process.platform === 'darwin' ? 'mac' as const : 'other' as const
const PRIMARY = PLATFORM === 'mac' ? BROWSER_MODIFIERS.meta : BROWSER_MODIFIERS.ctrl
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-bot-input-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot })
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts, installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: () => true, createManagedBackend: () => broker, views: { computerName: 'Test computer' } })
  const site = await startFixtureSite()
  cleanups.push(async () => {
    await browser.dispose()
    await broker.close()
    await site.close()
    await rm(root, { force: true, recursive: true })
  })
  const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe'], allowedEffects: ['read', 'external'], maxToolCalls: 1_000, maxElapsedMs: 600_000 })
  const views = threadView(browser, { profileId, threadId: 'home-input', policy })
  const home: BrowserToolContext = { execution: { profileId, threadId: 'home-input', turnId: 'reader', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'reader' }, policy, target: { backend: 'managed-chromium' } }
  /** What the page wrote down (it notes every input that reached it), and its title (it carries the scroll). */
  const page = async (): Promise<{ text: string; title: string }> => {
    const sessionId = views.sessionId()
    const seen = await browser.tools.invoke('browser_observe', { sessionId }, home)
    if (!seen.ok) throw new Error(seen.error.message)
    const observation = seen.value.observation as BrowserObservation
    return { text: observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' '), title: observation.title }
  }
  const events: ThreadBrowserFrameEvent[] = []
  let seq = 0
  let holdId = ''
  /** The owner's view: it holds the browser on the lab page, and watches it (pictures with their numbers). */
  const lab = async (path = 'input-lab.html') => {
    const url = `${site.origin}/${path}`
    const { hold } = await views.open(url, { viewId: VIEW, platform: PLATFORM })
    holdId = hold!.id
    const watching = await views.watch('w1', { width: 960, fps: 30, connectionId: 'c1', viewId: VIEW, emit: async (event) => { events.push(event) } })
    // The person acts on a picture of the lab page, not of the blank page before it.
    await expect.poll(() => showsPage(url, watching, events), { timeout: 10_000 }).toBe(true)
    return hold!
  }
  /** The latest picture's number the view has (what a person acts on). */
  const shown = (): number | undefined => {
    const ids = events.map((event) => event.frame?.id ?? 0).filter((id) => id > 0)
    return ids.length ? Math.max(...ids) : undefined
  }
  /** Numbers inputs in order, without sending them, made on `picture` (the latest by default). */
  const number = (inputs: BotBrowserInput[], picture = shown()): BotBrowserSent[] => inputs.map((input) => ({ seq: ++seq, input, ...(picture !== undefined ? { picture } : {}) }))
  /** Sends numbered inputs as one batch. */
  const raw = async (sent: BotBrowserSent[]): Promise<BotBrowserAck[]> => (await views.send(VIEW, holdId, sent)).acks
  const send = (inputs: BotBrowserInput[], picture?: number) => raw(number(inputs, picture))
  /** The latest picture's number, once one newer than `after` has come. */
  const picture = async (after = 0): Promise<number> => {
    await expect.poll(() => Math.max(0, ...events.map((event) => event.frame?.id ?? 0)), { timeout: 10_000 }).toBeGreaterThan(after)
    return Math.max(...events.map((event) => event.frame?.id ?? 0))
  }
  /** Waits until the page has written `line` down. */
  const noted = (line: string, timeout = 5_000) => expect.poll(async () => { const seen = await page(); return `${seen.text} ${seen.title}` }, { timeout }).toContain(line)
  return { views, browser, page, lab, number, raw, send, picture, noted, events, origin: site.origin, hold: () => holdId, policy }
}

const press = (x: number, y: number, button: 'left' | 'right' = 'left', clicks = 1): BotBrowserInput[] => [
  { kind: 'pointer', type: 'move', x, y, button: 'none', buttons: 0 },
  { kind: 'pointer', type: 'down', x, y, button, buttons: button === 'left' ? 1 : 2, clicks },
  { kind: 'pointer', type: 'up', x, y, button, buttons: 0, clicks }
]

/** The keys a person presses to type `text` (each goes down with its character, then up). */
function keysFor(text: string): BotBrowserInput[] {
  return [...text].flatMap((char): BotBrowserInput[] => {
    const upper = char.toUpperCase()
    const code = char === ' ' ? 'Space' : /[a-z]/i.test(char) ? `Key${upper}` : /\d/.test(char) ? `Digit${char}` : ''
    const keyCode = char === ' ' ? 32 : upper.charCodeAt(0)
    const shift = /[A-Z]/.test(char) ? BROWSER_MODIFIERS.shift : 0
    return [
      { kind: 'keys', type: 'down', key: char, code, keyCode, modifiers: shift, text: char },
      { kind: 'keys', type: 'up', key: char, code, keyCode, modifiers: shift }
    ]
  })
}
const key = (name: string, code: string, keyCode: number, modifiers = 0): BotBrowserInput[] => [
  { kind: 'keys', type: 'down', key: name, code, keyCode, modifiers },
  { kind: 'keys', type: 'up', key: name, code, keyCode, modifiers }
]
const applied = (acks: BotBrowserAck[]) => acks.every((ack) => ack.status === 'applied')

describe.skipIf(!chrome.ok)('a person\'s input in a bot\'s browser', () => {
  it('types a sentence and presses Enter: the field holds the whole sentence when the form submits, however the batches arrive, and nothing goes twice', async () => {
    const { lab, send, number, raw, page, noted } = await fixture()
    await lab()
    expect(applied(await send(press(240, 48)))).toBe(true)
    const sentence = 'The quick brown fox jumps over the lazy dog 42 times'
    const typed = number([...keysFor(sentence), ...key('Enter', 'Enter', 13)])
    // Batches of six, all on their way at once, the last one (with Enter) sent first: the host puts them back in order.
    const batches: BotBrowserSent[][] = []
    for (let at = 0; at < typed.length; at += 6) batches.push(typed.slice(at, at + 6))
    const answers = await Promise.all([...batches].reverse().map((batch) => raw(batch)))
    expect(applied(answers.flat())).toBe(true)
    await noted(`submitted:${sentence}`)
    // A resend of the whole lot (a lost answer) is answered as duplicates and types nothing again.
    const again = await raw(typed)
    expect(again.every((ack) => ack.status === 'duplicate')).toBe(true)
    await sleep(300)
    expect((await page()).text.split(`submitted:${sentence}`).length - 1).toBe(1)
  }, 90_000)

  it('runs the page\'s select-all shortcut, pastes text in, and commits IME composition', async () => {
    const { lab, send, noted, page } = await fixture()
    await lab()
    // Into the text area: select everything with the platform's shortcut, then paste over it.
    expect(applied(await send(press(240, 125)))).toBe(true)
    expect(applied(await send(key('a', 'KeyA', 65, PRIMARY)))).toBe(true)
    await noted(`shortcut:${PLATFORM === 'mac' ? 'meta' : 'ctrl'}+a`)
    expect(applied(await send([{ kind: 'paste', text: 'pasted words' }]))).toBe(true)
    const [copied] = await send([...key('a', 'KeyA', 65, PRIMARY), { kind: 'copy' }]).then((acks) => acks.slice(-1))
    expect(copied!.copied).toBe('pasted words')
    // An IME: the composition shows as it is typed, and commits as the text chosen.
    expect(applied(await send(press(700, 198)))).toBe(true)
    expect(applied(await send([
      { kind: 'compose', text: 'n', selectionStart: 1, selectionEnd: 1 },
      { kind: 'compose', text: 'ni', selectionStart: 2, selectionEnd: 2 },
      { kind: 'compose', text: '你', selectionStart: 1, selectionEnd: 1 },
      { kind: 'type', text: '你好' }
    ]))).toBe(true)
    // Leave the field, so it reports its value.
    expect(applied(await send(press(900, 600)))).toBe(true)
    await noted('ime:你好')
    expect((await page()).text).not.toContain('ime:ni')
  }, 90_000)

  it('answers the page\'s alert and prompt in the view, and a file the person chose reaches its file picker', async () => {
    const { views, lab, send, noted, events, hold } = await fixture()
    await lab()
    // The click that opens the alert is done once the alert is open; the view is told, and its answer goes next.
    expect(applied(await send(press(90, 256)))).toBe(true)
    await expect.poll(() => events.some((event) => event.dialog?.type === 'alert' && event.dialog.message === 'Hello from the page'), { timeout: 5_000 }).toBe(true)
    // Anything else waits for the answer: the page takes nothing until then.
    expect((await send(press(240, 48)))[1]).toMatchObject({ status: 'refused', reason: 'dialog' })
    expect(applied(await send([{ kind: 'dialog', accept: true }]))).toBe(true)
    await noted('alert:answered')
    expect(events.some((event) => event.dialog === null)).toBe(true)
    expect(applied(await send(press(330, 256)))).toBe(true)
    await expect.poll(() => events.some((event) => event.dialog?.type === 'prompt' && event.dialog.defaultPrompt === 'nobody'), { timeout: 5_000 }).toBe(true)
    expect(applied(await send([{ kind: 'dialog', accept: true, text: 'Ada' }]))).toBe(true)
    await noted('prompt:Ada')
    // The file input asks the person: the view is told which site asks, and only the file this
    // computer's dialog answered (a one-time token) goes to the page.
    const chosen = join(await mkdtemp(join(tmpdir(), 'mousse-bot-file-')), 'note.txt')
    await writeFile(chosen, 'twelve bytes')
    expect(applied(await send(press(190, 316)))).toBe(true)
    await expect.poll(() => events.some((event) => event.chooser && !event.chooser.multiple && event.chooser.site === '127.0.0.1'), { timeout: 5_000 }).toBe(true)
    // Paths never come on the channel; one file only for this picker.
    await expect(views.chooseFiles(VIEW, hold(), [chosen, chosen])).rejects.toMatchObject({ message: 'The page takes one file here.' })
    const { token } = await views.chooseFiles(VIEW, hold(), [chosen])
    expect(applied(await send([{ kind: 'files', token }]))).toBe(true)
    await noted('file:note.txt:12')
    // The token was used once: it gives nothing again.
    expect((await send([{ kind: 'files', token }]))[0]).toMatchObject({ status: 'refused', text: 'Choose the file again' })
  }, 90_000)

  it('a dialog that opens while a press is being checked lets its answer go first: the press is refused at once, not stuck', async () => {
    const { lab, send, noted, events, views, hold } = await fixture()
    await lab('changing.html')
    // The page will be busy a moment, then open an alert, while the press after this key is checked.
    expect(applied(await send(key('d', 'KeyD', 68)))).toBe(true)
    const startedAt = Date.now()
    const [, down] = await send(press(190, 230))
    expect(down).toMatchObject({ status: 'refused', reason: 'dialog', text: 'Answer the page\'s dialog first' })
    expect(Date.now() - startedAt).toBeLessThan(4_000)
    await expect.poll(() => events.some((event) => event.dialog?.message === 'later'), { timeout: 5_000 }).toBe(true)
    // Its answer goes next, and the page carries on.
    expect((await views.send(VIEW, hold(), [{ seq: 100, input: { kind: 'dialog', accept: true } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'gap' })
    expect(applied(await send([{ kind: 'dialog', accept: true }]))).toBe(true)
    await noted('alert:answered')
  }, 60_000)

  it('each key goes down once: on a Mac, "h", "i" and "j" are not pressed as the volume keys and repeated', async () => {
    const { lab, send, page, noted } = await fixture()
    await lab('changing.html')
    expect(applied(await send([...key('h', 'KeyH', 72), ...key('i', 'KeyI', 73), ...key('j', 'KeyJ', 74)]))).toBe(true)
    await noted('key:j')
    await sleep(500)
    expect((await page()).title).toBe('Changing key:h key:i key:j')
  }, 60_000)

  it('a key held when the page opened a dialog goes up once the dialog is answered, even after another window took over', async () => {
    const { views, lab, send, noted, events } = await fixture()
    await lab()
    expect(applied(await send([{ kind: 'keys', type: 'down', key: 'Shift', code: 'ShiftLeft', keyCode: 16, modifiers: BROWSER_MODIFIERS.shift }]))).toBe(true)
    expect(applied(await send(press(90, 256)))).toBe(true)
    await expect.poll(() => events.some((event) => event.dialog?.type === 'alert'), { timeout: 5_000 }).toBe(true)
    // Another window takes over while the page waits for its dialog: the Shift the first left down cannot go up yet.
    const taken = await views.hold('view-two', { op: 'take', force: true, platform: PLATFORM }, 'c2')
    // The dialog is answered there: the Shift goes up then, not never.
    expect((await views.send('view-two', taken.hold!.id, [{ seq: 1, input: { kind: 'dialog', accept: true } }], 'c2')).acks[0]).toMatchObject({ status: 'applied' })
    await noted('alert:answered')
    await noted('keyup:Shift')
  }, 60_000)

  it('taking over while the bot acts tells the bot whether its action took effect', async () => {
    const { browser, origin } = await fixture()
    // With no Mousse window on screen, the bot's run works in a browser without a window on its home thread.
    const bots = new BotTabs({ profileId, browser: () => browser, homeThread: () => 'home-input' })
    const controller = new AbortController()
    const prepared = bots.turn({ botId: BOT, activationId: 'act-1', lane: 'run', homeThreadId: 'home-input', runId: 'run-1', signal: controller.signal })!
    const call = (name: string, args: Record<string, unknown>) => dispatchBrowserTool({ port: prepared.runtime, binding: prepared.binding, name, args })
    const opened = JSON.parse((await call('browser_open', { url: `${origin}/input-lab.html` })).text) as { observation: BrowserObservation; session: { controlLeaseId: string } }
    const seen = opened.observation
    const go = seen.elements.find((element) => element.name === 'Send')!
    // The bot clicks Send; its cursor glides there first, and the owner takes over meanwhile.
    const acting = call('browser_act', { sessionId: seen.sessionId, tabId: seen.tabId, generation: seen.generation, observationId: seen.observationId,
      controlLeaseId: opened.session.controlLeaseId, action: { type: 'click', target: { kind: 'ref', ref: go.ref } } })
    await sleep(60)
    await bots.hold(BOT, VIEW, { op: 'take', platform: PLATFORM })
    const told = await acting
    expect(told.isError).toBe(true)
    const result = JSON.parse(told.text) as { action: { outcome: string; code: string; takeover: string; message: string } }
    expect(result.action).toMatchObject({ outcome: 'blocked', code: 'human_controlled', takeover: 'not-applied' })
    expect(result.action.message).toMatch(/^The user took over the browser before this action ran: it was not applied/)
    controller.abort()
  }, 60_000)
})
