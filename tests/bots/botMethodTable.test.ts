/**
 * `BOT_METHODS` is the one table of personal-bot methods: every bot method this daemon registers for its own clients,
 * and every one another device may call, has exactly one row, and the registrations and the access classes come from
 * it. Read from the real registrations, so a method registered by hand outside the table fails here.
 */
import { describe, expect, it } from 'vitest'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { BOT_METHODS, REMOTE_BOT_METHOD_NAMES, localBotMethods, type BotMethod } from '../../src/shared/bots/personal/methodTable'
import { READS, REACHABLE } from '../../src/mms/access/reachable'

const rows = BOT_METHODS as Record<BotMethod, { local?: object; remote?: object }>

/** What one local registration registers, on its own registry. */
function registered(register: (domains: DomainHandlerRegistry) => void): string[] {
  const domains = new DomainHandlerRegistry()
  register(domains)
  return [...domains.methods()]
}

const local = registered((domains) => registerPersonalBotMethods(domains, () => undefined))
const remote = remoteBotMethods({ bots: () => undefined }).map((method) => method.method)

describe('the bot method table', () => {
  it('has one row for every bot method registered here', () => {
    expect([...local].sort()).toEqual([...localBotMethods()].sort())
    for (const name of Object.keys(rows) as BotMethod[]) expect(local.includes(name) || remote.includes(name), name).toBe(true)
  })

  it('offers another device exactly its remote rows, once each, all with Full alone', () => {
    expect(new Set(remote).size).toBe(remote.length)
    expect([...remote].sort()).toEqual([...REMOTE_BOT_METHOD_NAMES].sort())
    for (const name of REMOTE_BOT_METHOD_NAMES) {
      expect(REACHABLE.engine.has(name) && REACHABLE.net.has(name), name).toBe(true)
      expect(READS.has(name), name).toBe(false)
    }
    // No bot method is reachable without being offered remotely, and a row only this computer serves offers nothing.
    expect([...REACHABLE.engine, ...REACHABLE.net].filter((name) => name in rows && !rows[name as BotMethod].remote)).toEqual([])
  })
})
