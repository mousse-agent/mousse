/**
 * Work reaches another computer only under the names of the devices it came from (`src/mms/access/workExit.ts`): this reads the source and lists
 * everything that holds or makes a connection to another computer. One that is not in the list fails here, so whoever
 * adds it says what it is for: `exit` when work can use it, and then it goes behind the way out.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '../../src/mms')
const BRIDGE = 'bridge/BridgeProfileService.ts'
const source = (file: string): string => readFileSync(join(ROOT, file), 'utf8')
/** How a client of another computer is come by: from the engine, the v1 session, the peers, or the bridge's routed one. */
const CLIENT = /\b(?:peers|engine|netEngine)\.client\(|\bnet\.session\(|\brouter\.client\b|new RoutedClient\(|new BridgeClient\(/

/** Outside the bridge: each file, and whose doing its calls are. */
const FILES: Record<string, string> = {
  'bridge/peers.ts': 'finds the connection for the bridge',
  'bridge/routed/ThreadRouter.ts': 'a window on this computer: `routesForPerson` lets no other call on',
  'netEngine/NetEngineService.ts': 'a window on this computer updates the other one',
  'speech/registerSpeechRemoteMethods.ts': 'a window on this computer sets up speech there'
}

/** What the bridge gives a client: `exit` is work; the rest only a person here, or this computer itself, sets off. */
const HOLDERS: Record<string, 'exit' | 'window' | 'copies'> = {
  remoteComputersPort: 'exit',
  otherComputersBots: 'exit',
  BotCarrier: 'exit',
  // Pulls what bots there keep for bots here; carrying it on goes through the exit.
  RemoteBotOutbox: 'copies',
  BridgeHub: 'window',
  ThreadRouter: 'window',
  BotRouter: 'window',
  RemoteBotApplets: 'window',
  RemoteBotFiles: 'window',
  RemoteAutomations: 'window',
  MergedLists: 'copies',
  RemoteBotRegistry: 'copies',
  RemoteBotTellings: 'copies',
  // `accessThereChanged`: what it was refused is asked for again. And the way out itself, whose client names the devices.
  '-': 'copies'
}

/** What each client in the bridge is given to: the call or constructor its line stands in. */
function holdersIn(text: string): Map<string, string | undefined> {
  const found = new Map<string, string | undefined>()
  let inside: { name: string; variable?: string } | undefined
  for (const line of text.split('\n')) {
    const opens = /^    (?:const (\w+) = |this\.\w+ = )(?:\(client: RoutedClient\) => )?(?:new )?(\w+)\(\{$/.exec(line)
    if (opens) inside = { name: opens[2]!, variable: opens[1] }
    if ((CLIENT.test(line) || line.includes('(client: RoutedClient) =>')) && !/^\s*(?:\/\/|\*)/.test(line)) found.set(inside?.name ?? '-', inside?.variable)
    if (/^    \}\)$/.test(line)) inside = undefined
  }
  return found
}

describe('the one way out', () => {
  const bridge = source(BRIDGE)
  const holders = holdersIn(bridge)

  it('every maker of a connection to another computer is known, and says whose doing its calls are', () => {
    const files = (readdirSync(ROOT, { recursive: true }) as string[])
      .map((file) => relative(ROOT, join(ROOT, file)).replaceAll('\\', '/'))
      .filter((file) => file.endsWith('.ts') && source(file).split('\n').some((line) => CLIENT.test(line) && !/^\s*(?:\/\/|\*)/.test(line)))
    expect(files.sort()).toEqual([...Object.keys(FILES), BRIDGE].sort())
    expect([...holders.keys()].sort()).toEqual(Object.keys(HOLDERS).filter((name) => holders.has(name) || HOLDERS[name] === 'exit').sort())
    for (const name of holders.keys()) expect(HOLDERS, name).toHaveProperty([name])
  })

  it('what work can use is handed to the way out, and to nothing that could use it past the way out', () => {
    const exit = Object.keys(HOLDERS).filter((name) => HOLDERS[name] === 'exit')
    const variables = exit.map((name) => holders.get(name)!)
    expect(variables).toEqual(['computersPort', 'otherBots', 'carrier'])
    const uses = (variable: string): string[] =>
      bridge.split('\n').map((line) => line.trim()).filter((line) => new RegExp(`\\b${variable}\\b`).test(line) && !line.startsWith(`const ${variable} = `) && !line.startsWith('//') && !line.startsWith('*'))
    const handed = 'return { computers: computersPort(client), bots: otherBots(client), carry: (input) => carrier.carry(input, (node, method, params, options) => client.callBot(node, method, params, options)) }'
    // The names of the computers are read from the port too (`ComputerNames`), which calls none of them.
    expect(uses('computersPort')).toEqual([handed, 'services.orchestrator.setRemoteComputers(computersPort(this.router.client), exit)'])
    expect(uses('otherBots')).toEqual([handed])
    expect(uses('carrier').filter((line) => /carrier\.carry\b/.test(line))).toEqual([handed])
    // Its client names the devices the work came from on each call.
    expect(bridge.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('const client = '))).toEqual(['const client = this.router.client.forWork(startedFrom)'])
  })

  it('finds one that is new', () => {
    const added = `${bridge}\n    const shortcut = new Shortcut({\n      client: this.router.client\n    })\n`
    expect(holdersIn(added).has('Shortcut')).toBe(true)
    expect(HOLDERS).not.toHaveProperty('Shortcut')
  })
})
