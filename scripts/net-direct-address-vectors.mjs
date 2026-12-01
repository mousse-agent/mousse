#!/usr/bin/env node
// Copies the helper's own cases for a typed Pair with IP address (wire 10.9, "Before dialing") from a mousse-net
// checkout into tests/netEngine/fixtures/direct-address.json, which tests/renderer/pairWithIpDialogs.test.ts reads.
// Run it again whenever native/net-helper/ENGINE_COMMIT moves:
//   node scripts/net-direct-address-vectors.mjs <mousse-net checkout at that commit>
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const net = process.argv[2]
if (!net) throw new Error('usage: node scripts/net-direct-address-vectors.mjs <mousse-net checkout>')
const read = (file) => JSON.parse(readFileSync(join(net, 'spec', 'vectors', file), 'utf8'))
const commit = execFileSync('git', ['-C', net, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

const cases = []
const add = (address, ok, from) => {
  if (!cases.some((item) => item.address === address)) cases.push({ address, ok, from })
}
// The route grammar the joiner reads a typed address with (10.2.1). Pair with IP also refuses IPv4-mapped IPv6.
for (const { hint, result } of read('ticket.json').route_hints.cases) {
  if (!hint.startsWith('tcp://')) continue
  const mapped = result.tcp?.host.ipv6?.startsWith('00000000000000000000ffff')
  add(hint.slice('tcp://'.length), !!result.tcp && !mapped, 'ticket.json route_hints')
}
// Addresses Pair with IP itself starts with or keeps: the start step's result, and the stored records.
const joiner = read('direct-joiner.json')
for (const record of joiner.records) if (record.address) add(record.address, true, 'direct-joiner.json records')
for (const sequence of joiner.sequences)
  for (const step of sequence.steps)
    if (step.op === 'start' && step.address) add(step.address, step.result !== 'bad_address', `direct-joiner.json ${sequence.name}`)

const out = join(import.meta.dirname, '..', 'tests', 'netEngine', 'fixtures', 'direct-address.json')
writeFileSync(out, `${JSON.stringify({ engineCommit: commit, cases }, null, 2)}\n`)
console.log(`${cases.length} cases from mousse-net ${commit} -> ${out}`)
