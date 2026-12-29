/**
 * What an automation does when the thread it runs in is put away or deleted, through the real profile
 * (`MmsProfileServices`): an archive keeps its pull request watch, and a delete leaves it going in a thread of its own.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import type { CreateScheduledJobInput } from '../src/shared/types'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function profile(): { services: MmsProfileServices; home: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-automation-thread-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.loadProfile(home),
    { homeDir: home, repoRoot: home, headless: true },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
  )
  cleanup.push(() => services.stop())
  return { services, home }
}

const PULL_REQUEST = { number: 7, url: 'https://example.com/pr/7', host: 'example.com', nameWithOwner: 'o/r', headRefName: 'f', baseRefName: 'main', headRepository: null, isCrossRepository: false, linkedAt: '2026-01-01T00:00:00.000Z' }

describe('the thread an automation runs in', () => {
  const make = (services: MmsProfileServices, name: string, input: Partial<CreateScheduledJobInput>) =>
    services.scheduled.createJob({ name, prompt: 'Go on.', schedule: { kind: 'cron', expr: '0 8 * * *' }, starter: 'local', ...input })

  it('deleted, leaves it going in one of its own that may do no more; what was private, or needed the thread, goes with it', async () => {
    const { services, home } = profile()
    const folder = join(home, 'course')
    mkdirSync(folder)
    const project = services.projects.openProject(folder)
    const lesson = services.threads.createThread('CPU lesson', project.id, project.path, { started: true, permissionMode: 'ask' })
    const secret = services.threads.createThread('Diary', undefined, undefined, { started: true, localOnly: true, permissionMode: 'ask' })
    const other = services.threads.createThread('Other', undefined, undefined, { started: true, permissionMode: 'full' })
    services.threads.updateThreadMeta(lesson.id, { pullRequest: PULL_REQUEST } as never)
    const daily = make(services, 'Lesson', { threadId: lesson.id })
    const diary = make(services, 'Diary', { threadId: secret.id })
    const review = make(services, 'On review', { schedule: { kind: 'manual' }, threadId: lesson.id, threadEvent: { threadId: lesson.id, number: 7, events: ['review'] } })
    const elsewhere = make(services, 'Elsewhere', { threadId: other.id })
    // It wakes on that pull request and runs in threads of its own, so it needs the thread too.
    const watching = make(services, 'Watching', { schedule: { kind: 'manual' }, newThreadEachRun: true, threadEvent: { threadId: lesson.id, number: 7, events: ['review'] } })
    // It ran in the private thread before.
    const ran = (threadId: string) => ({ runAt: '2026-12-01T08:00:00.000Z', status: 'ok' as const, output: `Said in ${threadId}`, threadId })
    services.scheduled.updateJob(elsewhere.id, { runHistory: [ran(secret.id), ran(other.id)] })

    for (const id of [lesson.id, secret.id]) {
      await services.orchestrator.archiveThread(id, true, { waitForStop: true })
      await services.deleteThreadForGood(id)
    }
    await services.deletesSettled()

    const left = services.scheduled.getJob(daily.id)!
    expect(left).toMatchObject({ enabled: true, projectId: project.id, permissionMode: 'ask', nextRunAt: daily.nextRunAt })
    expect(left.threadId).toBeUndefined()
    expect(services.scheduled.getJob(diary.id)).toBeUndefined()
    expect(services.scheduled.getJob(review.id)).toBeUndefined()
    expect(services.scheduled.getJob(watching.id)).toBeUndefined()
    expect(services.scheduled.getJob(elsewhere.id)).toMatchObject({ threadId: other.id, runHistory: [ran(other.id)] })
  }, 60_000)

  it('archived, still wakes it on its pull request', async () => {
    const { services } = profile()
    const thread = services.threads.createThread('Fix checkout', undefined, undefined, { started: true })
    services.threads.updateThreadMeta(thread.id, { pullRequest: PULL_REQUEST } as never)
    make(services, 'On review', { schedule: { kind: 'manual' }, threadId: thread.id, threadEvent: { threadId: thread.id, number: 7, events: ['review'] } })
    services.syncThreadEventWatch(thread.id)
    const watching = { mode: 'event', state: 'watching', ended: null }
    expect(services.pullRequestWatch.status(thread.id)).toMatchObject(watching)
    await services.orchestrator.archiveThread(thread.id, true, { waitForStop: true })
    expect(services.threads.getThread(thread.id)?.archivedAt).toBeDefined()
    expect(services.pullRequestWatch.status(thread.id)).toMatchObject(watching)
  }, 60_000)
})
