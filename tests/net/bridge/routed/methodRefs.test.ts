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
})
