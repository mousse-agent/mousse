#!/usr/bin/env node
// The Groups test bench: the real desktop and phone apps against one Spaces server on this computer, and many native
// clients against one.
// docs/groups-bench.md says what it needs and what it proves.
import { parseArgs } from 'node:util'
import { Missing } from './groups-bench/lib.mjs'

const USAGE = `Usage:
  node scripts/groups-bench.mjs prepare --phone <mousse-client checkout> [--only desktop,server,phone,keys]
      Builds the two apps and the server once, and again whenever one changed.
  node scripts/groups-bench.mjs prepare --only managed
      Builds what only a managed run needs, after the others.
  node scripts/groups-bench.mjs run [--fault phone-cut-off|lost-history] [--avd <name>]
      Two people write to each other from both apps, the server and the phone app restart, and they write again.
  node scripts/groups-bench.mjs run --sends [--managed] [--fault never-mended|sent-twice|other-group] [--avd <name>]
      Messages and the server's answers to them get lost on the way, in two Groups. Each must arrive once, where it belongs.
  node scripts/groups-bench.mjs run --managed [--fault lost-history|old-passes] [--avd <name>]
      The same on the managed server, with a stand-in for Mousse Plus. The phone app only signs in and finds the Group.
  node scripts/groups-bench.mjs prepare --only server,load
      Builds what a load run needs, and nothing else: no app, no Android and no "npm ci".
  node scripts/groups-bench.mjs joint --phone <mousse-client checkout> [--only <scenario>[,<scenario>...]] [--avd <name>]
      The phone paired with the desktop on one plain server: what works today (pair-and-talk), then the phone's joint
      scenarios from that checkout. One that is not offered yet is named and not run, and the run does not pass.
  node scripts/groups-bench.mjs load [--smoke] [--fault stalls|stray]
      5,000 native clients on one server, one busy Group for half an hour and a quiet one beside it: about 40 minutes.
      --smoke is a small trial of the same in under a minute. It says nothing about the plan's targets.
  node scripts/groups-bench.mjs requests [--delay <ms>]
      How long the desktop app takes to open a channel and for a message each way, and every request it makes for that,
      with the server 35 and 200 ms away (there and back), or as far as --delay says.

  --fault breaks one thing on purpose: the run must then fail and say what was missing.

Exit status: 0 every check held, 1 a check failed or an app does not meet a requirement, 2 nothing was tested (something is missing first).`

async function main(argv) {
  let options
  try {
    options = parseArgs({ args: argv, allowPositionals: true, options: { phone: { type: 'string' }, only: { type: 'string' }, fault: { type: 'string' }, avd: { type: 'string' }, managed: { type: 'boolean' }, sends: { type: 'boolean' }, smoke: { type: 'boolean' }, delay: { type: 'string' }, help: { type: 'boolean' } } })
  } catch (error) {
    throw new Missing(`${error.message}\n\n${USAGE}`)
  }
  const { values, positionals } = options
  if (values.help) return console.log(USAGE)
  const taken = new Map([['prepare', ['phone', 'only']], ['run', ['fault', 'avd', 'managed', 'sends']], ['joint', ['phone', 'only', 'avd']], ['load', ['smoke', 'fault']], ['requests', ['delay']]]).get(positionals[0])
  if (!taken || positionals.length > 1 || Object.entries(values).some(([name, value]) => !taken.includes(name) || !value)) throw new Missing(USAGE)
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Missing('the bench runs on Linux on x86-64 only')
  if (positionals[0] === 'prepare') {
    const { ALWAYS, PARTS, prepare } = await import('./groups-bench/builds.mjs')
    const parts = values.only?.split(',') ?? ALWAYS
    if (!parts.every((part) => PARTS.includes(part))) throw new Missing(`--only takes ${PARTS.join(', ')}`)
    return prepare({ parts, phone: values.phone })
  }
  // At once: a program that could not be ended must not hold the bench open, and the kernel ends it with the bench.
  if (positionals[0] === 'load') process.exit(await (await import('./groups-bench/load.mjs')).runLoad(values))
  if (positionals[0] === 'joint') process.exit(await (await import('./groups-bench/joint-run.mjs')).runJoint(values))
  if (positionals[0] === 'requests') process.exit(await (await import('./groups-bench/requests.mjs')).runRequests(values))
  const { runBench } = await import('./groups-bench/run.mjs')
  process.exit(await runBench(values))
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message)
  process.exitCode = error instanceof Missing ? 2 : 1
})
