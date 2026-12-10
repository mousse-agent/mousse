import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { createBrowserAutomation } from '../src/mms/browser/automation'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { browserUploadsFolder } from '../src/mms/browser/uploads'
import { botUploadSource, projectUploadSource } from '../src/mms/run/mcp/appTools/browserUploads'
import { NO_FILE_SCOPE } from '../src/mms/bots/files/BotFileAccess'
import type { BotAuthority } from '../src/shared/bots/personal/authority'
import type { BrowserToolContext, BrowserToolResult } from '../src/shared/browser/automation'
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import type { ExecutionPolicySnapshot } from '../src/shared/execution/types'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite, workerRequest } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()

/** What the page's file input shows: the names of its files, or "No file chosen". */
function chosen(observation: BrowserObservation): string {
  return observation.elements.map((element) => element.text ?? '').join(' ')
}

describe('who may name a file to upload', () => {
  const root = mkdtempSync(join(tmpdir(), 'mousse-upload-scope-'))
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  mkdirSync(project)
  mkdirSync(outside)
  writeFileSync(join(project, 'cv.txt'), 'my cv')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  symlinkSync(join(outside, 'secret.txt'), join(project, 'link.txt'))

  const refusal = async (open: () => Promise<unknown>) => {
    try { await open(); return undefined } catch (error) { return error as { code: string; message: string } }
  }

  it("opens a thread's file in its project folder, and refuses anything else with how to name one", async () => {
    const source = projectUploadSource(project)!
    const file = await source.open(join(project, 'cv.txt'))
    expect(file.size).toBe(5)
    await file.close()
    const outsideRefused = await refusal(() => source.open(join(outside, 'secret.txt')))
    expect(outsideRefused).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining("outside this thread's project folder") })
    // A link in the folder is checked by where it really leads.
    expect(await refusal(() => source.open(join(project, 'link.txt')))).toMatchObject({ code: 'artifact_denied' })
    expect(await refusal(() => source.open('cv.txt'))).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining('give the full path of each file') })
    expect(await refusal(() => source.open(join(project, 'gone.txt')))).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining('There is no file at') })
    // A pipe is refused at once, never waited on for something to write to it.
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [join(project, 'pipe.txt')])
      expect(await refusal(() => source.open(join(project, 'pipe.txt')))).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining('not a plain file') })
    }
    expect(projectUploadSource(undefined)).toBeUndefined()
  })

  it("opens a bot's file in its files folder, and refuses one its owner did not allow", async () => {
    const files = join(root, 'bot-files')
    const scratch = join(root, 'bot-scratch')
    mkdirSync(files)
    mkdirSync(scratch)
    writeFileSync(join(files, 'cv.txt'), 'bot cv')
    const bot = { workspace: { roots: [files], access: 'write', writeRoots: [files], scratch, files }, files: NO_FILE_SCOPE } as unknown as BotAuthority
    const source = botUploadSource(bot)!
    const file = await source.open(join(files, 'cv.txt'))
    expect(file.size).toBe(6)
    await file.close()
    expect(await refusal(() => source.open(join(outside, 'secret.txt')))).toMatchObject({ code: 'artifact_denied' })
    // A bot without folders uploads nothing.
    expect(botUploadSource({ workspace: null } as unknown as BotAuthority)).toBeUndefined()
  })
})

describe.skipIf(!chrome.ok)('uploading a file into a page', () => {
  let origin = ''
  let closeSite: () => Promise<void> = async () => undefined
  const root = mkdtempSync(join(tmpdir(), 'mousse-upload-'))
  const profileId = randomUUID()
  const profileRoot = join(root, 'profile')
  const artifactRoot = join(profileRoot, 'browser', 'worker-artifacts')
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  let broker: BrowserBroker
  let artifacts: BrowserArtifactService
  let automation: ReturnType<typeof createBrowserAutomation>
  let context: BrowserToolContext

  beforeAll(async () => {
    const site = await startFixtureSite()
    origin = site.origin
    closeSite = site.close
    for (const folder of [profileRoot, artifactRoot, project, outside]) mkdirSync(folder, { recursive: true })
    writeFileSync(join(project, 'cv.txt'), 'my cv')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    broker = new BrowserBroker({ profileRoot, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    artifacts = new BrowserArtifactService({ profileId, profileRoot, workerArtifactRoot: artifactRoot })
    automation = createBrowserAutomation({
      profileId, profileRoot, broker,
      decorateObservation: (ctx, observation) => artifacts.decorateObservation(ctx, observation),
      stageUpload: (scope, file, maxBytes) => artifacts.stageUpload(scope, file, maxBytes),
      dropUploads: (scope) => artifacts.dropUploads(scope)
    })
    const policy: ExecutionPolicySnapshot = {
      id: `policy-${profileId}`, profileId, version: 1,
      allowedTools: ['browser_open', 'browser_tabs', 'browser_observe', 'browser_find', 'browser_act', 'browser_wait', 'browser_extract'],
      allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract'],
      allowedEffects: ['read', 'write', 'external'], approvalEffects: [], maxToolCalls: 100, maxElapsedMs: 600_000, maxArtifactBytes: 10_000_000
    }
    context = {
      execution: { profileId, threadId: 'thread-upload', turnId: 'turn-upload', actor: { kind: 'agent', definitionId: 'agent' }, policySnapshotId: policy.id, source: 'cli', cancellationId: 'cancel-upload' },
      policy, vision: false, target: { backend: 'managed-chromium' },
      uploads: projectUploadSource(project)
    }
  }, 180_000)

  afterAll(async () => {
    await automation?.sessions.closeAll()
    await broker?.close()
    await artifacts?.dispose()
    await closeSite()
  })

  async function openPage(): Promise<{ session: BrowserSessionRecord; observation: BrowserObservation }> {
    const opened = await automation.tools.invoke('browser_open', { url: `${origin}/upload.html` }, context)
    if (!opened.ok) throw new Error(JSON.stringify(opened.error))
    return { session: opened.value.session!, observation: opened.value.observation! }
  }

  function upload(page: { session: BrowserSessionRecord; observation: BrowserObservation }, action: Record<string, unknown>, ctx = context): Promise<BrowserToolResult> {
    const input = page.observation.elements.find((element) => element.name === 'Files')!
    return automation.tools.invoke('browser_act', {
      sessionId: page.session.id, tabId: page.observation.tabId, generation: page.observation.generation,
      observationId: page.observation.observationId, controlLeaseId: page.session.controlLeaseId,
      action: { type: 'upload', target: { kind: 'ref', ref: input.ref }, ...action }, timeoutMs: 15_000
    }, ctx)
  }

  it('puts a file from the allowed folder in the file input, from a staged copy', async () => {
    const page = await openPage()
    expect(chosen(page.observation)).toContain('No file chosen')
    const uploaded = await upload(page, { files: [join(project, 'cv.txt')] })
    expect(uploaded.ok, JSON.stringify(!uploaded.ok && uploaded.error)).toBe(true)
    if (!uploaded.ok) return
    expect(chosen(uploaded.value.action!.observation!)).toContain('cv.txt')
    // The page read a copy in the session's uploads folder, not the file itself.
    const staged = browserUploadsFolder(artifactRoot, profileId, page.session.id)
    expect(readdirSync(staged).flatMap((folder) => readdirSync(join(staged, folder)))).toEqual(['cv.txt'])
    // Closing the session drops its copies.
    await automation.sessions.close(context, page.session.id)
    expect(existsSync(staged)).toBe(false)
  }, 120_000)

  it('refuses a file outside the allowed folder, and a call or a turn that brings its own paths, and the input stays empty', async () => {
    const page = await openPage()
    const outsideFile = await upload(page, { files: [join(outside, 'secret.txt')] })
    expect(outsideFile.ok).toBe(false)
    if (!outsideFile.ok) expect(outsideFile.error).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining("outside this thread's project folder") })
    // A model that names the staged copies itself is refused before anything is read.
    const forged = await upload(page, { files: [join(project, 'cv.txt')], resolvedArtifacts: [{ artifactId: 'a', path: join(outside, 'secret.txt'), byteLength: 6, displayName: 'secret.txt' }] })
    expect(forged.ok).toBe(false)
    if (!forged.ok) expect(forged.error.code).toBe('invalid_action')
    // A turn with no folder to take files from uploads nothing.
    const { uploads: _uploads, ...noFolder } = context
    const none = await upload(page, { files: [join(project, 'cv.txt')] }, noFolder)
    expect(none.ok).toBe(false)
    if (!none.ok) expect(none.error).toMatchObject({ code: 'artifact_denied', message: expect.stringContaining('no folder to take them from') })
    // The broker itself lets no path through that Mousse did not stage for the session.
    mkdirSync(browserUploadsFolder(artifactRoot, profileId, page.session.id), { recursive: true })
    const direct = await broker.call(workerRequest(profileId, 'act', {
      requestId: 'forged_upload', sessionId: page.session.id, tabId: page.observation.tabId, generation: page.observation.generation,
      observationId: page.observation.observationId, controlLeaseId: page.session.controlLeaseId, timeoutMs: 10_000,
      action: { type: 'upload', target: { kind: 'ref', ref: page.observation.elements.find((element) => element.name === 'Files')!.ref }, files: ['x'],
        resolvedArtifacts: [{ artifactId: 'a', path: join(outside, 'secret.txt'), byteLength: 6, displayName: 'secret.txt' }] }
    }))
    expect(direct.ok).toBe(false)
    expect(direct.error).toMatchObject({ code: 'artifact_denied', message: 'Upload file was not staged by Mousse' })
    const observed = await automation.tools.invoke('browser_observe', { sessionId: page.session.id, tabId: page.observation.tabId }, context)
    expect(observed.ok && chosen(observed.value.observation!)).toContain('No file chosen')
  }, 120_000)
})
