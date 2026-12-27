import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { decideReview, pendingReviews, relatedItems } from '../../../src/mms/bots/memory/itemReviews'
import { botItem, saveBotItem } from '../../../src/mms/bots/memory/items'
import { OwnerAsks } from '../../../src/mms/bots/ownerAsks'
import { BotStore } from '../../../src/mms/bots/store/BotStore'

/**
 * Which other asks a finding may change, over a real bots.db. Inputs that change what may be reviewed: how the other
 * item is connected (a record, its words, nothing), its state (open, delivered, dropped, stopped, forgotten), whose it
 * is, its version, and the finding's own state (open, settled, replaced, forgotten).
 */

let home: string
let store: BotStore
let memory: BotMemoryStore
let asks: OwnerAsks
let count = 0

function open() {
  store = new BotStore({ profileHome: home })
  memory = new BotMemoryStore({ db: store.db })
  asks = new OwnerAsks(store)
}
function restart() {
  store.close()
  open()
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bot-reviews-'))
  open()
})
afterEach(() => {
  store.close()
  rmSync(home, { recursive: true, force: true })
})

function ask(text: string, botId = 'ada') {
  const id = `m${++count}`
  memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: `bm:${id}`, text: `${text} please` })
  return asks.save(botId, id, `chat-${id}`, [text], memory)[0]!
}
type Ask = ReturnType<typeof ask>
const source = (text: string) => memory.append({ botId: 'ada', kind: 'tool_result', who: 'tool', sourceKey: `s${++count}`, external: true, text })!
function readPage(url: string) {
  const key = `page${++count}`
  memory.append({ botId: 'ada', kind: 'tool_call', who: 'bot', sourceKey: key, text: 'web_fetch', json: { tool: 'web_fetch', input: { url } } })
  return memory.append({ botId: 'ada', kind: 'tool_result', who: 'tool', sourceKey: `${key}:result`, external: true, text: 'A page.' })!
}
function claim(on: Ask, op: 'found' | 'reliesOn', text: string, seq: number, supersedes?: string) {
  const result = saveBotItem(memory, 'ada', { lane: 'run', activationId: 'work', id: on.item, evidence: { ask: on.ask, outside: false, [op]: { claim: text, source: `j${seq}`, ...(supersedes ? { supersedes } : {}) } } })
  if ('error' in result) throw new Error(result.reason)
  return result.evidence![op]!
}
const at = (on: Ask) => `${on.item}@${botItem(memory, 'ada', on.item)!.rev}`
const decide = (on: Ask, finding: string, items: string[]) => decideReview(memory, 'ada', on.item, on.ask, { finding, items })
const pending = (on: Ask) => pendingReviews(memory, 'ada', botItem(memory, 'ada', on.item)!)
const related = (on: Ask) => new Map(relatedItems(memory, 'ada', on.item).items.map((entry) => [entry.item.split('@')[0]!, entry]))
const states = () => store.db.statement("SELECT key, value FROM bot_memory_state WHERE key GLOB 'review:*' ORDER BY key").all()
function launch(on: Ask, kind: 'work' | 'thread') {
  const { key } = asks.reserve({ botId: 'ada', ask: on.ask, from: 'chat', caller: 'home', kind, destination: 'd', payload: {}, mayStart: true, workEnded: () => false })
  if (kind === 'work') {
    const id = `work-${++count}`
    store.db.statement(`INSERT INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, created_at) VALUES(?, 'ada', 'r', 'g', '{}', ?, 'running', '2026-12-27')`).run(id, id)
    asks.settle('ada', key, { workId: id })
    return id
  }
  asks.settle('ada', key, { threadId: `t-${on.item}` })
  const job = store.openJob({ id: `job-${++count}`, botId: 'ada', activationId: 'chat', threadId: `t-${on.item}`, title: 'Job', request: 'Do it', askedBy: 'owner', ownerAsk: on.ask })
  return job.id
}

describe('candidates', () => {
  it('tells recorded connections from a shared name, and offers differently worded work without claiming a link', () => {
    const research = ask('Research Mercury plans')
    const cites = ask('Write onboarding copy')
    const samePage = ask('Decide our prices')
    const gives = ask('List launch risks')
    const namesake = ask('Order the Mercury thermometer')
    const silent = ask('Prepare slides')
    const theirs = claim(gives, 'found', 'Launch is on 4 May.', source('4 May'))
    const finding = claim(research, 'found', 'A free tier exists.', readPage('https://example.com/plans'))
    claim(research, 'reliesOn', 'Launch stays in May.', Number(theirs.slice(1)))
    claim(samePage, 'reliesOn', 'Rivals ask for a card.', readPage('https://example.com/plans'))
    const reliance = claim(cites, 'reliesOn', 'Signup needs no card.', Number(finding.slice(1)))
    const seen = related(research)
    expect(seen.get(cites.item)).toMatchObject({ item: at(cites), why: [`its ${reliance} cites your ${finding}`], claims: [`reliesOn ${reliance}`] })
    expect(seen.get(samePage.item)!.why).toEqual(['read the same page'])
    expect(seen.get(gives.item)!.why[0]).toMatch(`cites its ${theirs}`)
    expect(seen.get(namesake.item)!.why).toEqual(['similar words only'])
    expect(seen.get(silent.item)!.why).toEqual(['recent, no recorded link'])
    // The other direction: the work that relied on it finds what it came from.
    expect(related(cites).get(research.item)!.why).toEqual([`your ${reliance} cites its ${finding}`])
    expect(JSON.stringify([...seen.values()])).not.toMatch(/ask for a card|needs no card|4 May/)
  })

  it('stays bounded, and a crowd of namesakes hides neither a recorded connection nor differently worded work', () => {
    const affected = ask('Draft the signup page')
    const other = ask('Prepare slides')
    const research = ask('Research Mercury plans')
    const finding = claim(research, 'found', 'A free tier exists.', source('Free'))
    claim(affected, 'reliesOn', 'Nobody offers it free.', Number(finding.slice(1)))
    for (let index = 0; index < 20; index++) ask(`Mercury errand ${index}`)
    const { items, more } = relatedItems(memory, 'ada', research.item)
    expect(items).toHaveLength(10)
    expect(items[0]!.item).toBe(at(affected))
    expect(items.map((entry) => entry.item)).toContain(at(other))
    expect(more).toBe(12)
  })

  it('shows only this bot\'s own asks', () => {
    const research = ask('Research plans')
    ask('Secret plans of the other bot', 'bob')
    saveBotItem(memory, 'ada', { text: 'A promise about plans', lane: 'run', by: 'promise' })
    expect(relatedItems(memory, 'ada', research.item)).toEqual({ items: [], more: 0 })
  })
})

describe('settling a finding', () => {
  function scenario() {
    const research = ask('Research plans')
    const pricing = ask('Decide our prices')
    const finding = claim(research, 'found', 'A free tier exists.', source('Free'))
    return { research, pricing, finding }
  }

  it('stays open over a restart until a decision commits, then is given out once however often it is replayed', () => {
    const { research, pricing, finding } = scenario()
    restart()
    expect(pending(research)).toEqual({ match: [finding], recheck: [] })
    const target = at(pricing)
    expect(decide(research, finding, [target])).toEqual({ finding, items: [target] })
    restart()
    expect(pending(research).match).toEqual([])
    expect(pending(pricing).recheck).toEqual([{ finding, from: research.item, for: target }])
    // The receiving turn took it, and the item moved on: a late retry must not bring it back.
    memory.setState('ada', `review:${finding.slice(1)}:${pricing.item}`, { v: 1, rev: 0, status: 'consumed' })
    saveBotItem(memory, 'ada', { id: pricing.item, note: 'Checked', lane: 'run' })
    const before = states()
    expect(decide(research, finding, [target])).toEqual({ finding, items: [target] })
    expect(decide(research, finding, [])).toHaveProperty('error')
    expect(states()).toEqual(before)
  })

  it('records that nothing is affected', () => {
    const { research, pricing, finding } = scenario()
    expect(decide(research, finding, [])).toEqual({ finding, items: [] })
    expect(pending(research).match).toEqual([])
    expect(pending(pricing).recheck).toEqual([])
    expect(decide(research, finding, [at(pricing)])).toHaveProperty('error')
  })

  it('leaves delivered work closed and still lets it be reviewed', () => {
    const { research, pricing, finding } = scenario()
    const work = launch(pricing, 'work')
    store.moveActivation(work, ['running'], 'done')
    saveBotItem(memory, 'ada', { id: pricing.item, state: 'done', lane: 'chat' })
    expect(related(research).get(pricing.item)?.state).toBe('done')
    expect(decide(research, finding, [at(pricing)])).not.toHaveProperty('error')
    expect(pending(pricing).recheck).toHaveLength(1)
    expect(botItem(memory, 'ada', pricing.item)!.state).toBe('done')
  })

  const refusals: Record<string, (s: ReturnType<typeof scenario>) => string> = {
    'dropped work': ({ pricing }) => { saveBotItem(memory, 'ada', { id: pricing.item, state: 'dropped', lane: 'chat' }); return at(pricing) },
    'work that was stopped': ({ pricing }) => { store.moveActivation(launch(pricing, 'work'), ['running'], 'cancelled', { endReason: 'stopped' }); return at(pricing) },
    'a stopped thread job': ({ pricing }) => { store.db.statement("UPDATE bot_jobs SET state = 'stopped', ended_at = '2026-12-27' WHERE id = ?").run(launch(pricing, 'thread')); return at(pricing) },
    'an ask handed to another bot': ({ pricing }) => { asks.handoff({ botId: 'ada', ask: pricing.ask, from: 'chat', caller: 'home', to: 'bob', messageId: 'x', text: 'Prices' }); return at(pricing) },
    'a forgotten item': ({ pricing }) => { const ref = at(pricing); memory.forget('ada', { refs: [`j${botItem(memory, 'ada', pricing.item)!.source}`], by: 'chat' }); return ref }
  }
  it.each(Object.keys(refusals))('refuses %s, keeps the finding open and does not offer it', (name) => {
    const s = scenario()
    const fine = ask('Write onboarding copy')
    const bad = refusals[name]!(s)
    const before = states()
    expect(related(s.research).has(s.pricing.item)).toBe(false)
    // One bad name refuses the whole decision.
    expect(decide(s.research, s.finding, [at(fine), bad])).toHaveProperty('error')
    expect(states()).toEqual(before)
    expect(pending(s.research).match).toEqual([s.finding])
  })

  it('refuses a changed version, itself, another bot\'s item, another item\'s finding and a claim that is no finding', () => {
    const { research, pricing, finding } = scenario()
    const stale = at(pricing)
    saveBotItem(memory, 'ada', { id: pricing.item, note: 'Now per seat', lane: 'chat' })
    const elsewhere = Array.from({ length: 5 }, (_, index) => ask(`Other ${index}`, 'bob')).at(-1)!
    for (const items of [[stale], [at(research)], [`${elsewhere.item}@1`], [pricing.item], [at(pricing), stale]])
      expect(decide(research, finding, items)).toHaveProperty('error')
    expect(decide(pricing, finding, [])).toHaveProperty('error')
    expect(decideReview(memory, 'ada', research.item, 'an-earlier-ask', { finding, items: [] })).toHaveProperty('error')
    expect(decide(research, claim(research, 'reliesOn', 'Prices are monthly.', source('Monthly')), [])).toHaveProperty('error')
    expect(pending(research).match).toEqual([finding])
    expect(decide(research, finding, [at(pricing)])).not.toHaveProperty('error')
  })

  it('rolls every review back when the decision can\'t be written whole', () => {
    const { research, pricing, finding } = scenario()
    store.db.database.exec("CREATE TRIGGER full BEFORE UPDATE ON bot_memory_state WHEN NEW.value LIKE '%consumed%' BEGIN SELECT RAISE(ABORT, 'full'); END")
    expect(() => decide(research, finding, [at(pricing)])).toThrow()
    restart()
    expect(pending(research).match).toEqual([finding])
    expect(pending(pricing).recheck).toEqual([])
  })

  it('a correction takes over: the old reviews end, and who had the old version is said', () => {
    const { research, pricing, finding } = scenario()
    decide(research, finding, [at(pricing)])
    const newer = claim(research, 'found', 'The free tier ended.', source('Ended'), finding)
    expect(pending(pricing).recheck).toEqual([])
    expect(pending(research).match).toEqual([newer])
    expect(related(research).get(pricing.item)!.why).toContain('was given an earlier version of your finding')
    // One replaced before it was settled can't be settled any more.
    const newest = claim(research, 'found', 'The free tier is back.', source('Back'), newer)
    expect(decide(research, newer, [])).toMatchObject({ error: expect.stringContaining(newest) })
    expect(related(research).get(pricing.item)!.why).toContain('was given an earlier version of your finding')
    expect(decide(research, newest, [at(pricing)])).toEqual({ finding: newest, items: [at(pricing)] })
    expect(pending(pricing).recheck).toEqual([{ finding: newest, from: research.item, for: at(pricing) }])
  })

  it('an unmatched correction keeps only the prior targets open across another correction and restart', () => {
    const { research, pricing, finding } = scenario()
    const unrelated = ask('Review a new lease')
    const close = (on: Ask) => saveBotItem(memory, 'ada', { id: on.item, state: 'done', lane: 'chat' })
    decide(research, finding, [at(pricing)])
    const newer = claim(research, 'found', 'The free tier ended.', source('Ended'), finding)
    const newest = claim(research, 'found', 'The free tier is back.', source('Back'), newer)
    restart()
    expect(close(unrelated)).not.toHaveProperty('error')
    expect(close(pricing)).toHaveProperty('error')
    expect(decide(research, newest, [])).toEqual({ finding: newest, items: [] })
    expect(close(pricing)).not.toHaveProperty('error')
    expect(botItem(memory, 'ada', pricing.item)?.state).toBe('done')
  })

  it('forgetting a correction releases the hold on recipients who already checked the original', () => {
    const { research, pricing, finding } = scenario()
    decide(research, finding, [at(pricing)])
    memory.setState('ada', `review:${finding.slice(1)}:${pricing.item}`, { v: 1, rev: 0, status: 'consumed' })
    const newer = claim(research, 'found', 'The free tier ended.', source('Ended'), finding)
    const close = () => saveBotItem(memory, 'ada', { id: pricing.item, state: 'done', lane: 'chat' })
    expect(close()).toHaveProperty('error')
    memory.forget('ada', { refs: [newer], by: 'chat' })
    expect(close()).toMatchObject({ item: { state: 'done' } })
  })

  it('forgetting the finding or its item takes every review and hint with it', () => {
    const { research, pricing, finding } = scenario()
    const copy = ask('Write onboarding copy')
    claim(copy, 'reliesOn', 'Signup needs no card at all.', Number(finding.slice(1)))
    decide(research, finding, [at(pricing), at(copy)])
    memory.forget('ada', { refs: [finding], by: 'chat' })
    expect(states()).toEqual([])
    expect(related(research).get(copy.item)).toMatchObject({ why: ['recent, no recorded link'] })
    expect(related(research).get(copy.item)).not.toHaveProperty('claims')
    expect(decide(research, finding, [])).toHaveProperty('error')
  })
})
