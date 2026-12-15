/**
 * Every protocol method and every domain method declares its reference fields, and a method that is also a routed row
 * or a bot row declares exactly what that row declares (`refDeclarations.ts`).
 */
import { describe, expect, it } from 'vitest'
import { ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import { BOT_METHODS, type BotMethodRow } from '../../../../src/shared/bots/personal/methodTable'
import { PROTOCOL_METHODS } from '../../../../src/mms/protocol/types'
import { PROTOCOL_METHOD_REFS, PROTOCOL_METHODS_AS_ROUTED } from '../../../../src/mms/protocol/methodRefs'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { registerSecretMethods } from '../../../../src/mms/secrets/registerMethods'
import { registerWorkflowRunMethods } from '../../../../src/mms/workflows/registerRunMethods'
import { registerBrowserViewMethods } from '../../../../src/mms/browser/viewer/registerBrowserViewMethods'
import { registerSourceControlMethods } from '../../../../src/mms/sourceControl/registerMethods'
import { registerAutomationMethods } from '../../../../src/mms/automations/registerMethods'
import { registerPersonalBotMethods } from '../../../../src/mms/bots/registerMethods'
import { registerBotDeviceMethods } from '../../../../src/mms/bots/deviceMethods'
import { registerBotBrowserMethods } from '../../../../src/mms/bots/browser/registerBotBrowserMethods'
import { registerExtensionMethods } from '../../../../src/mms/extensions/registerMethods'
import { registerPanelMethods } from '../../../../src/mms/extensions/registerPanelMethods'
import { registerBrowserMethods } from '../../../../src/mms/browser/registerBrowserMethods'

const never = (): never => {
  throw new Error('not called')
}

describe('method declarations', () => {
  it('every protocol method has one, and one that is a routed row has its row\'s', () => {
    for (const method of PROTOCOL_METHODS) {
      expect(PROTOCOL_METHOD_REFS[method], method).toBeDefined()
      const routed = Object.hasOwn(ROUTED_METHODS, method)
      expect(PROTOCOL_METHODS_AS_ROUTED.has(method), method).toBe(routed)
      if (routed) expect(PROTOCOL_METHOD_REFS[method], method).toBe(ROUTED_METHODS[method].refs)
    }
    // A job by its id, as the routed rows that name one, and the jobs it answers with: their ids, drafts and bots.
    expect(PROTOCOL_METHOD_REFS['scheduled.get']).toMatchObject({
      params: { jobs: ['id'] },
      result: {
        jobs: ['job.id', 'job.draft.draftId', 'jobs[].id', 'jobs[].draft.draftId'],
        bots: expect.arrayContaining(['job.bot.botId', 'jobs[].heldTo.botId', 'jobs[].draft.who.botId']),
        threads: ['job.draft.managerThreadId', 'jobs[].draft.managerThreadId']
      }
    })
    expect(PROTOCOL_METHOD_REFS['scheduled.status']).toEqual({ keys: 'routed', result: { jobs: ['status.activeJobId', 'status.activeJobIds[]'] } })
    // A routed row declares no result thread it does not qualify today: a draft's manager thread waits for slice 10.
    for (const method of ['scheduled.list', 'scheduled.create', 'scheduled.run'] as const) {
      expect(PROTOCOL_METHOD_REFS[method], method).toMatchObject({ result: { bots: expect.arrayContaining(['jobs[].bot.botId']) } })
      expect(PROTOCOL_METHOD_REFS[method], method).not.toMatchObject({ result: { threads: expect.anything() } })
    }
  })

  it('every domain method a routed row or a bot row names has that row\'s declaration', () => {
    const domains = new DomainHandlerRegistry()
    registerSecretMethods(domains, never)
    registerWorkflowRunMethods(domains, never)
    registerBrowserViewMethods(domains, never)
    registerSourceControlMethods(domains, never)
    registerAutomationMethods(domains, never)
    registerPersonalBotMethods(domains, () => undefined)
    registerBotDeviceMethods(domains, () => undefined)
    registerBotBrowserMethods(domains, () => undefined)
    let routed = 0
    for (const method of domains.methods()) {
      const refs = domains.refsOf(method)
      expect(refs, method).toBeDefined()
      if (Object.hasOwn(ROUTED_METHODS, method)) {
        routed++
        expect(refs, method).toBe(ROUTED_METHODS[method].refs)
      }
      if (Object.hasOwn(BOT_METHODS, method)) expect(refs, method).toBe((BOT_METHODS as Record<string, BotMethodRow>)[method].refs)
    }
    const domainRows = Object.entries(ROUTED_METHODS).filter(([, row]) => row.via === 'domain').map(([method]) => method)
    expect(routed).toBe(domainRows.filter((method) => domains.has(method)).length)
    expect(domainRows.every((method) => domains.has(method)), 'every domain row is registered by these').toBe(true)
  })

  // What each handler really carries (the review of #3205), pinned to its declaration.
  it('declares the jobs, bots and threads the handlers carry', () => {
    const domains = new DomainHandlerRegistry()
    registerAutomationMethods(domains, never)
    registerExtensionMethods(domains, never)
    registerPanelMethods(domains, never)
    registerBrowserMethods(domains, never)
    const refsOf = (method: string) => domains.refsOf(method)
    const jobAndAll = { jobs: expect.arrayContaining(['job.id', 'jobs[].id']), bots: expect.arrayContaining(['job.bot.botId', 'jobs[].bot.botId']) }
    // R2: a webhook's new secret and its end answer with the job and every job.
    for (const method of ['scheduled.webhook.rotate', 'scheduled.webhook.disable'] as const)
      expect(PROTOCOL_METHOD_REFS[method], method).toMatchObject({ params: { jobs: ['id'] }, result: jobAndAll })
    // R3: the thread that made a job may be on another computer.
    for (const method of ['scheduled.list', 'scheduled.create', 'scheduled.update', 'scheduled.pause', 'scheduled.run'] as const)
      expect(PROTOCOL_METHOD_REFS[method], method).toMatchObject({ result: { pointers: expect.arrayContaining(['job.createdByThread', 'jobs[].createdByThread', 'jobs[].createdBy']) } })
    // R4–R6: the Automations list, Keep, and the inbox.
    expect(refsOf('automations.list')).toMatchObject({
      result: {
        jobs: expect.arrayContaining(['items[].link.jobId', 'jobs[].id', 'remoteJobs[].id']),
        bots: expect.arrayContaining(['items[].link.botId', 'items[].attention.answer.botId'])
      }
    })
    expect(refsOf('automations.keep')).toMatchObject({ params: { jobs: ['jobId'] }, result: { jobs: ['job.id'] } })
    expect(refsOf('automations.inbox.list')).toMatchObject({
      result: { jobs: ['runs[].jobId', 'tuning[].jobId', 'meta[].jobId', 'month.byJob{}'], bots: ['runs[].botId', 'runs[].items[].assignee.botId'] }
    })
    expect(refsOf('automations.inbox.calibrate')).toMatchObject({ result: { jobs: ['note.jobId'] } })
    // R7: a draft is a job; its Who may be a bot.
    expect(refsOf('automations.drafts.turnOn')).toMatchObject({ params: { jobs: ['draftId'] }, result: { jobs: expect.arrayContaining(['job.id']) } })
    expect(refsOf('automations.drafts.discard')).toMatchObject({ params: { jobs: ['draftId'] } })
    expect(refsOf('automations.drafts.answered')).toMatchObject({ params: { jobs: ['draftId'] } })
    expect(refsOf('automations.drafts.setWho')).toMatchObject({ params: { jobs: ['draftId'], bots: ['who.botId'] }, result: { jobs: expect.arrayContaining(['job.id']) } })
    expect(refsOf('automations.drafts.nextWho')).toMatchObject({ params: { bots: ['botId', 'who.botId'] } })
    expect(refsOf('automations.drafts.create')).toMatchObject({ result: { jobs: expect.arrayContaining(['job.id']) } })
    // R8–R10: bots by id, a moved bot's old ref, an offer's and a grant's bots, marks by bot.
    expect(PROTOCOL_METHOD_REFS['bots.remote.list']).toMatchObject({ result: { bots: ['bots[].id'] } })
    expect((BOT_METHODS as Record<string, BotMethodRow>)['bots.personal.list'].refs).toMatchObject({ result: { bots: ['bots[].id'] } })
    expect(PROTOCOL_METHOD_REFS['bots.transfer']).toMatchObject({ result: { bots: ['previousBotId'] } })
    expect(PROTOCOL_METHOD_REFS['bots.remote.offerSend']).toMatchObject({ params: { bots: ['to'] } })
    expect(PROTOCOL_METHOD_REFS['bots.remote.grantOpen']).toMatchObject({ params: { bots: ['recipients[]'] } })
    for (const method of ['bots.marks.list', 'bots.marks.set'] as const) expect(PROTOCOL_METHOD_REFS[method], method).toMatchObject({ result: { bots: ['marks{}'] } })
    // R11–R13: thread rows' pointers and answering bot, the reordered threads, a transfer's thread.
    expect(PROTOCOL_METHOD_REFS['threads.list']).toMatchObject({ result: { pointers: expect.arrayContaining(['threads[].runsOn', 'threads[].startedFrom.agent.thread']) } })
    expect(PROTOCOL_METHOD_REFS['threads.reorder']).toMatchObject({ result: { threads: ['all[].id'] } })
    expect(PROTOCOL_METHOD_REFS['runs.transfers']).toMatchObject({ result: { threads: ['transfers[].targetThreadId'] } })
    expect(PROTOCOL_METHOD_REFS['threads.create']).toMatchObject({ params: { bots: ['answeredAs.botId'] }, result: { bots: expect.arrayContaining(['thread.answeredAs.botId']) } })
    // R14: an extension's bots and muted threads.
    expect(refsOf('extensions.list')).toMatchObject({ result: { bots: ['extensions[].connectedBotIds[]'] } })
    expect(refsOf('extensions.connections')).toMatchObject({ result: { threads: ['mutedThreadIds[]'], bots: ['bots[].botId'] } })
    expect(refsOf('extensions.setConnection')).toMatchObject({ params: { bots: ['botId'] }, result: { threads: ['mutedThreadIds[]'] } })
    // Own pass: a tab attached to a bot's home thread.
    expect(refsOf('browser.attachments.register')).toMatchObject({ params: { threads: ['botHomeThreadId'] } })
  })

  // Fields that would change what a routed row's result has rewritten today wait for slice 10.
  it('declares no thread or project on a routed row that the router does not rewrite today', () => {
    for (const method of ['thread.snapshot', 'automations.inbox.counts', 'automations.list', 'scheduled.list'] as const) {
      const refs = ROUTED_METHODS[method].refs
      const result = refs === 'none' ? undefined : refs.result
      expect(result?.threads ?? [], method).not.toEqual(expect.arrayContaining(['turnSnapshot{}', 'jobs[].draft.managerThreadId']))
      expect(result?.projects ?? [], method).not.toContain('byProject{}')
    }
  })
})
