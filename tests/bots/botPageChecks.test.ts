import { ScheduledJobService } from '../../src/mms/scheduled/ScheduledJobService'
import type { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as fetcher from '../../src/mms/net-public/publicFetch'
import { botFixture, createBot, T0, flush, start, finish, type BotFixture } from './botFixture'
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }))
let f: BotFixture, botId: string
let body = 'old page'
beforeEach(async () => {
  body = 'old page'
  vi.spyOn(fetcher, 'publicFetch').mockImplementation(async () => ({ status:200, headers:{}, body:Buffer.from(body) }))
  f = botFixture(); ({botId} = await createBot(f, {name:'Page reader',reply:'Hi.'}))
})
afterEach(() => { f.close(); vi.restoreAllMocks() })
const runs = () => f.store.listActivations(botId).filter(r => r.trigger.kind === 'schedule')
async function add(contains?: string) {
  const entry = f.bots.addSchedule(botId,{when:{kind:'interval',minutes:5},prompt:'Tell me when it changes.',onlyIfChanged:{url:'https://example.com/tickets',...(contains ? {contains} : {})}},'owner')
  await f.bots.reconcileOnStartup(); return entry
}
async function check(min: number) {
  const at = new Date(T0+min*60_000)
  await f.tickSchedules(at); await flush(); return f.tickSchedules(at)
}

it('a fresh scheduler recovers the admitted occurrence after a crash through findOccurrence',async()=>{
  const entry=await add(); await check(5); body='changed'
  await f.tickSchedules(new Date(T0+10*60_000)); await flush()
  const jobs=(f.scheduler as unknown as {store:ScheduledJobStore}).store
  const finish=vi.spyOn(jobs,'finishBotClaim').mockReturnValueOnce(null)
  await f.tickSchedules(new Date(T0+10*60_000)); finish.mockRestore()
  expect(runs()).toHaveLength(1)
  const claim=f.scheduler.getJob(entry.jobId)!.runClaim!
  expect(claim).toBeDefined()
  jobs.updateJob(entry.jobId,{runClaim:{...claim,pid:2_147_000_090,processInstanceId:'dead-page-scheduler'}})
  f.scheduler.beginShutdown()
  const restarted=new ScheduledJobService({runIsolated:async()=>{throw Error('no agent job')}},jobs)
  const find=vi.fn(input=>f.bots.findScheduledOccurrence(input))
  const run=vi.fn(input=>f.bots.runScheduledOccurrence(input))
  restarted.setClock(()=>new Date(T0+10*60_000)); restarted.setRunLedger(f.automationRuns)
  restarted.setBotRunner({findOccurrence:find,runOccurrence:run})
  try {
    await restarted.tickNow()
    expect(find).toHaveBeenCalledWith({botId,scheduleId:entry.scheduleId,occurrenceKey:claim.occurrenceKey})
    expect(run).not.toHaveBeenCalled(); expect(runs()).toHaveLength(1)
    expect(restarted.getJob(entry.jobId)?.runClaim).toBeUndefined()
    expect(restarted.getJob(entry.jobId)?.lastStatus).toBe('ok')
  } finally {restarted.beginShutdown()}
})

it.each(['removed','ended'])('a %s schedule keeps a running run file until its run ends',async how=>{
  const entry=await add(); await check(5); body='changed'; await check(10)
  const row=runs()[0]!,file=join(f.store.directory,'scratch',row.id,'page-change.txt')
  const {payload}=await start(f,row.id)
  if(how==='removed') f.scheduler.deleteJob(entry.jobId)
  else {f.scheduler.updateJob(entry.jobId,{state:'completed',expiresAt:new Date(T0+11*60_000).toISOString()});await f.bots.maintain(new Date(T0+12*60_000))}
  expect(existsSync(file)).toBe(true)
  await finish(f,payload); expect(existsSync(file)).toBe(false)
})
it.each(['webhook:delivery-1','event:2026-11-18T10:00:00.000Z=checks_passed'])('never replays non-time bot claim %s as nextRunAt',async key=>{
 const entry=await add(), jobs=(f.scheduler as unknown as {store:ScheduledJobStore}).store
 jobs.updateJob(entry.jobId,{state:'running',runClaim:{occurrenceKey:key,pid:2_147_000_090,processInstanceId:'dead',token:'dead',claimedAt:new Date(T0).toISOString(),heartbeatAt:new Date(T0).toISOString()}})
 jobs.reconcileStaleRunningJobs(new Date(T0+60_000))
 expect(jobs.getJob(entry.jobId)?.nextRunAt).not.toBe(key)
})
