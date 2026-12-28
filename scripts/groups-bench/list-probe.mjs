// Throwaway: which step makes another member's first list fail. Native client and server only, no app.
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NativeDevice } from './device.mjs'
import { Server } from './server.mjs'
const [, , binary, client] = process.argv
const id = () => randomBytes(16).toString('hex')
const short = (v) => JSON.stringify(v).slice(0, 400)
const tell = (promise) => promise.then(short, (e) => 'ERROR ' + (e.code ?? e.message))
let bad = 0
async function run(name, { genesis = true, bot, channel, twice }) {
  const folder = mkdtempSync(join(tmpdir(), 'probe-')), at = (n) => join(folder, n)
  const server = new Server({ binary: resolve(binary), folder: at('server'), log: (t) => process.stdout.write('   [server] ' + t) })
  await server.prepare()
  const sam = await server.keygen('sam.key'); await server.keygen('mina.key')
  const { group } = await server.makeGroup({ name: 'Harbour Bakery', owner: 'Mina', ownerKey: 'mina.key', member: 'Sam', memberPublicKey: sam })
  for (const who of ['mina', 'sam']) server.provision(at(who), { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
  await server.start()
  const as = async (who, act) => { const d = new NativeDevice({ binary: resolve(client), folder: at(who) }); try { return await act((op, input = {}) => d.request(op, input)) } finally { await d.stop() } }
  console.log('== ' + name)
  if (genesis) await as('mina', async (ask) => {
    const { groups: [g] } = await ask('groups.list')
    const { groupId } = g
    let info = await ask('groups.info', { groupId })
    let botId
    if (bot) { ({ botId } = await ask('groups.bots.register', { groupId, opId: id(), expectedRevision: info.revision, name: 'Ledger' })); info = await ask('groups.info', { groupId }) }
    if (channel) await ask('groups.channels.create', { groupId, opId: id(), expectedRevision: info.revision, name: 'design', memberIds: [g.myMemberId], botIds: botId ? [botId] : [] })
    if (twice) console.log('   mina lists again:', await tell(ask('groups.list')))
  })
  await as('sam', async (ask) => {
    const first = await ask('groups.list')
    const row = first.groups[0]
    const ok = row && !row.unreachable
    if (!ok) bad++
    console.log(`   sam's first list: ${ok ? 'fine' : 'FAILED'} ${short(first)}`)
    if (!row) return
    console.log("   sam's info:", await tell(ask('groups.info', { groupId: row.groupId })))
    console.log("   sam's second list:", await tell(ask('groups.list')))
  })
  await server.stop()
}
await run('before the first signed record', { genesis: false })
await run('after it', {})
await run('and the owner lists again', { twice: true })
await run('with a bot', { bot: true })
await run('with a channel Sam is not in', { channel: true })
await run('with both', { bot: true, channel: true })
console.log(bad + ' failed'); process.exitCode = bad ? 1 : 0
