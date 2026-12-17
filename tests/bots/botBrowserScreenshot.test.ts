/**
 * A bot's browser_screenshot is saved, never sent to its owner by itself (no browser: a scripted browser service): with
 * the bot's files folder the picture is saved under `images/<date>/`, nothing waits for the activation's next message
 * (`takeToolImages`), and the bot is told where it is and that its owner sees it only when it shows it; the model still
 * gets the picture alone. Without a files folder nothing is saved or kept.
 *
 * What keeps a screenshot from being saved, and the bot is told so: its images folder is a link out of its files folder.
 * How many pictures one message shows does not limit what is saved, as none rides along with the message.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BotTabs, type BotTabsBrowser } from '../../src/mms/bots/browser/BotTabs'
import { MAX_IMAGES_PER_MESSAGE, resetToolImages, takeToolImages } from '../../src/mms/bots/chat/toolImages'
import { dispatchBrowserTool } from '../../src/mms/orchestrator/browser/dispatch'
import { BrowserArtifactService } from '../../src/mms/browser/BrowserArtifactService'
import type { BrowserSessionRecord } from '../../src/shared/browser/types'
import type { BrowserToolContext } from '../../src/shared/browser/automation'

const profileId = '44444444-4444-4444-8444-444444444444'
const BOT = 'bot-shotshotshot'
/** A PNG as the browser worker hands it over: its first bytes are what makes it a picture. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])

const folders: string[] = []
afterEach(() => {
  resetToolImages()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/**
 * A browser service with no Mousse window on screen (the bot's run falls back to a browser without one) and one managed
 * session whose screenshot is `PNG`. The screenshot is saved in the real artifact store under the scope of the call that
 * took it (its run included), as the session manager saves it, so reading it back checks the same ownership as the app.
 */
function fakeService(mediaType = 'image/png'): BotTabsBrowser {
  let record: BrowserSessionRecord | undefined
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-shot-store-')))
  folders.push(root)
  const artifacts = new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
  return {
    windowPresent: () => false,
    botTabs: () => [],
    botTabStates: () => [],
    dispatch: async (context: BrowserToolContext, name: string) => {
      if (name === 'browser_open') {
        record = { id: 'sess_1', profileId, threadId: 'home', persistent: false, backend: 'managed-chromium', browserVersion: '1', generation: 1, lifecycle: 'agent-controlled', controlLeaseId: 'lease_1', createdAt: '', updatedAt: '' }
        return { ok: true, value: { session: record, observation: { tabId: 'tab_1', sessionId: 'sess_1' } } }
      }
      if (name === 'browser_screenshot') {
        const { execution } = context
        const ref = await artifacts.put({ profileId, threadId: execution.threadId, runId: execution.runId, sessionId: 'sess_1' }, { bytes: PNG, mediaType, displayName: 'browser-observation.png' }, 1024 * 1024)
        return { ok: true, value: { observation: { tabId: 'tab_1', sessionId: 'sess_1', screenshot: { artifactId: ref.id, pixelWidth: 1, pixelHeight: 1, cssToImageScaleX: 1, cssToImageScaleY: 1 } } } }
      }
      return { ok: true, value: { observation: { tabId: 'tab_1', sessionId: 'sess_1' } } }
    },
    sessions: {
      trustedSessionScope: () => { if (!record) throw new Error('none'); return { threadId: 'home', record } }
    },
    artifacts,
  } as unknown as BotTabsBrowser
}

/** A bot's browser over the fake service; `turn` is one activation's. */
function browser(mediaType?: string) {
  const service = fakeService(mediaType)
  const bots = new BotTabs({ profileId, browser: () => service, homeThread: () => 'home' })
  const turn = (activationId: string, filesFolder?: string) => {
    const made = bots.turn({ botId: BOT, activationId, lane: 'run', homeThreadId: 'home', runId: `run-${activationId}`, signal: new AbortController().signal, ...(filesFolder ? { filesFolder } : {}) })!
    // On a model that sees images, as the bot's app tool calls it.
    const binding = { ...made.binding, vision: true }
    return {
      open: async () => {
        const opened = await dispatchBrowserTool({ port: made.runtime, binding, name: 'browser_open', args: { url: 'https://example.com/' } })
        expect(opened.isError, opened.text).toBe(false)
      },
      screenshot: () => dispatchBrowserTool({ port: made.runtime, binding, name: 'browser_screenshot', args: {} })
    }
  }
  return { turn }
}

/** One activation's browser_screenshot of the page it opened. */
async function screenshot(activationId: string, filesFolder?: string) {
  const run = browser().turn(activationId, filesFolder)
  await run.open()
  return run.screenshot()
}

/** The path a screenshot's result says it was saved at. */
const savedAt = (text: string) => /\[Saved in your files folder: (.+?)\. Your owner sees it only when you show it/.exec(text)?.[1]

const filesFolder = () => {
  const files = join(realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-shot-'))), 'files')
  folders.push(join(files, '..'))
  return files
}

describe("a bot's browser screenshot", () => {
  it('with its files folder is saved there, is not sent with its next message, and the bot is told where; without one, none of that', async () => {
    const files = filesFolder()
    const kept = await screenshot('act-kept', files)
    // The control: the same screenshot with no files folder.
    const plain = await screenshot('act-plain')
    for (const result of [kept, plain]) {
      expect(result.isError, result.text).toBe(false)
      // The model sees the picture as before: no note rides along with it.
      expect(result.image).toStrictEqual({ data: PNG.toString('base64'), mimeType: 'image/png' })
    }
    // Saved as the PNG the browser took, under images/<date>/ in its files folder; nothing waits for the next message.
    expect(takeToolImages('act-kept')).toEqual([])
    const saved = savedAt(kept.text)
    expect(saved, kept.text).toBeDefined()
    expect(saved!.startsWith(join(files, 'images'))).toBe(true)
    expect(saved!).toMatch(/[\\/]images[\\/]\d{4}-\d{2}-\d{2}[\\/]browser-screenshot-[^\\/]+\.png$/)
    expect(readFileSync(saved!).equals(PNG)).toBe(true)
    // The bot is told where, and how its owner sees it, on one line after the tool's own output; without a files folder
    // the output is unchanged.
    const lines = kept.text.split('\n')
    expect(lines.at(-1)).toContain(saved!)
    expect(lines.at(-1)).not.toContain('Your owner sees this picture under your next message')
    // Each screenshot is its own artifact: the outputs match apart from its id.
    const sameShot = (text: string) => text.replace(/"artifactId":"[^"]+"/g, '"artifactId":"<id>"')
    expect(sameShot(lines.slice(0, -1).join('\n'))).toBe(sameShot(plain.text))
    expect(takeToolImages('act-plain')).toEqual([])
  })

  it('is not kept through a link out of the files folder, and the bot is told it was not saved', async () => {
    const files = filesFolder()
    const outside = join(files, '..', 'outside')
    mkdirSync(outside)
    mkdirSync(files)
    try {
      symlinkSync(outside, join(files, 'images'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      return // No way to make a link here: nothing to check.
    }
    const result = await screenshot('act-link', files)
    expect(result.isError, result.text).toBe(false)
    expect(result.image?.data).toBe(PNG.toString('base64'))
    expect(savedAt(result.text)).toBeUndefined()
    expect(result.text).toContain('Not saved in your files folder')
    expect(readdirSync(outside, { recursive: true })).toEqual([])
    expect(takeToolImages('act-link')).toEqual([])
  })

  it('whose picture cannot be read back says why and where it is saved, instead of a failed browser call', async () => {
    // A saved screenshot that is not a PNG: reading its picture back fails after the browser took it.
    const run = browser('image/jpeg').turn('act-unread')
    await run.open()
    const result = await run.screenshot()
    expect(result.isError).toBe(true)
    expect(result.image).toBeUndefined()
    expect(result.text).not.toContain('Browser tool dispatch failed')
    expect(result.text).toContain('could not be attached')
    expect(result.text).toContain('must be PNG')
    const saved = /It is saved at (.+)$/m.exec(result.text)?.[1]
    expect(saved).toBeDefined()
    expect(readFileSync(saved!).equals(PNG)).toBe(true)
  })

  it('past the pictures one message shows, is still saved, as none rides along with the message', async () => {
    const files = filesFolder()
    const run = browser().turn('act-many', files)
    await run.open()
    const paths = new Set<string>()
    for (let n = 0; n <= MAX_IMAGES_PER_MESSAGE; n += 1) {
      const result = await run.screenshot()
      expect(result.isError, result.text).toBe(false)
      const saved = savedAt(result.text)
      expect(saved, result.text).toBeDefined()
      expect(readFileSync(saved!).equals(PNG)).toBe(true)
      paths.add(saved!)
    }
    expect(paths.size).toBe(MAX_IMAGES_PER_MESSAGE + 1)
    expect(takeToolImages('act-many')).toEqual([])
  })
})
