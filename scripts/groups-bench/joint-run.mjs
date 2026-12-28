// One joint run (`groups-bench.mjs joint`): the real desktop app and the real Android app paired on loopback, one plain
// Spaces server, Bea and Cy on native clients, and the phone's scenarios from a mousse-client checkout. It checks what
// it needs first, starts everything for itself alone, runs `pair-and-talk` and the scenarios, takes everything down and
// writes the report. Exit status as for `run`: 0 every scenario held, 1 one failed or is not offered yet, 2 nothing ran.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { revision, root, withBuilds } from './builds.mjs'
import { SIMULATED as STAND_IN } from './consent.mjs'
import { Desktop } from './desktop.mjs'
import { createJointWorld, notOffered, pairAndTalk, pairWithFull } from './joint.mjs'
import { createFreshWorld } from './joint-fresh.mjs'
import { Keyring } from './keyring.mjs'
import { Failed, Missing } from './lib.mjs'
import { Phone } from './phone.mjs'
import { openRun } from './report.mjs'
import { prerequisites } from './run.mjs'
import { Server } from './server.mjs'
import { session, summary } from './session.mjs'

/** The scenario of what works today: it has no counterpart in the phone's list. */
export const BASIC = 'pair-and-talk'
/** Long enough for every scenario, the slow ones included (each waits out a ten-minute deadline). */
const LONGEST = 50 * 60_000
/** The phone half of the joint check, in a mousse-client checkout. */
export const PHONE_HALF = ['scripts/joint-check/steps.mjs', 'scripts/joint-check/fault-proxy.mjs', 'scripts/joint-check/android/phone.mjs']

/** Loads the phone half from `checkout`, or says what is missing there. */
export async function phoneHalf(checkout) {
  if (!checkout) throw new Missing('--phone <mousse-client checkout> says where the phone half of the joint check is')
  const missing = PHONE_HALF.filter((file) => !existsSync(join(checkout, file)))
  if (missing.length) throw new Missing(`${checkout} has no ${missing.join(', ')}: it needs a mousse-client checkout with scripts/joint-check`)
  const [steps, proxy, android] = await Promise.all(PHONE_HALF.map((file) => import(pathToFileURL(join(checkout, file)).href)))
  return { ...steps, FaultProxy: proxy.FaultProxy, jointPhone: android.jointPhone }
}

/** What runs: `pair-and-talk` and every scenario, or only those named (comma-separated), in that order. Always after pairing. */
export function chosen(scenarios, only) {
  const names = [BASIC, ...scenarios.map((one) => one.name)]
  if (only === undefined) return names
  const asked = only.split(',').map((name) => name.trim()).filter(Boolean)
  const unknown = asked.filter((name) => !names.includes(name))
  if (!asked.length || unknown.length) throw new Missing(`--only takes one or more of ${names.join(', ')}, separated by commas${unknown.length ? ` (not ${unknown.join(', ')})` : ''}`)
  return [...new Set(asked)]
}

/** What a scenario that could not run puts in `unmet`, so that the run never counts it as passed. */
export const notOfferedYet = (name, missing) => ({
  device: 'joint check', requirement: `NOT OFFERED YET: ${name}`, message: missing.join('; '), seen: 'not run', issue: 'see "scenarios" in report.json',
})

/**
 * A reporter for the phone's scenarios: each step goes into the report as the bench's own do, but a failed step ends only
 * its scenario, not the run.
 */
export function scenarioReport(report, say) {
  return {
    async step(name, seenBy, act) {
      const from = Date.now()
      const entry = { name, seenBy, ok: false, ms: 0 }
      report.steps.push(entry)
      try {
        const result = await act()
        entry.ok = true
        return result
      } catch (error) {
        entry.problem = error.message
        throw error
      } finally {
        entry.ms = Date.now() - from
        say(`${entry.ok ? 'ok  ' : 'FAIL'} ${(entry.ms / 1000).toFixed(1).padStart(5)} s  ${name} [${seenBy}]`)
      }
    },
  }
}

/** Runs the chosen scenarios one after the other. Gives each with how it ended; throws `Failed` at the end if one failed. */
export async function runScenarios({ names, half, world, report, say, step, desktop, server, run, pictures }) {
  const results = []
  for (const name of names) {
    if (name === BASIC) {
      report.messages = await pairAndTalk({ world, desktop, server, step, run })
      results.push({ name, result: 'passed' })
      continue
    }
    const scenario = half.SCENARIOS.find((one) => one.name === name)
    const missing = notOffered(scenario, world.offers, world)
    if (missing.length) {
      results.push({ name, result: 'not offered yet', missing })
      report.unmet.push(notOfferedYet(name, missing))
      say(`NOT OFFERED YET  ${name}: ${missing.join('; ')}`)
      continue
    }
    try {
      await half.runScenario(world, scenario, { report: scenarioReport(report, say), pictures })
      results.push({ name, result: 'passed' })
    } catch (error) {
      results.push({ name, result: 'failed', problem: error.message })
    }
  }
  report.scenarios = results
  const failed = results.filter((one) => one.result === 'failed')
  if (failed.length) throw new Failed(`${failed.length} scenario(s) failed: ${failed.map((one) => `${one.name} (${one.problem})`).join('; ')}`)
  return results
}

export function runJoint({ phone: given, only, avd }) {
  const checkout = given && resolve(given)
  return withBuilds('use', () => joint({ checkout, only, avd }))
}

async function joint({ checkout, only, avd }) {
  const half = await phoneHalf(checkout)
  // A fresh install has a world of its own, with no profile on the phone: it runs only when named, and alone.
  const namedOnly = new Set((half.NAMED_ONLY ?? []).map((one) => one.name))
  half.SCENARIOS = [...half.SCENARIOS, ...(half.NAMED_ONLY ?? [])]
  const isFresh = (name) => namedOnly.has(name)
  const names = chosen(half.SCENARIOS, only).filter((name) => only !== undefined || !isFresh(name))
  const fresh = names.some(isFresh)
  if (fresh && !names.every(isFresh)) throw new Missing('the fresh-install scenarios run alone (--only fresh-…): their phone has no Groups profile, which no other scenario can start from')
  // The debug networking helper is part of `managed`: it is what pairs with the phone.
  const needs = await prerequisites({ avd, managed: true })
  const tested = { bench: await revision(root), phoneHalf: await revision(checkout), ...needs.builds }
  const { id, out, ending, report, say, place, logTo, step, close } = openRun()
  Object.assign(report, {
    server: 'private', scenario: 'joint', fault: null, messages: null, tested, android: { avd: needs.avd, version: null },
    people: { Mina: ['desktop app'], Jo: ['Android debug app, paired with the desktop app'], Bea: ['native client, no app'], Cy: ['native client, no app'] },
    simulated: [`${STAND_IN}: the desktop's system confirmation of a Group change`, ...(half.SIMULATED ?? [])],
    chosen: names, scenarios: [], unmet: [], offers: null, consent: null,
  })
  say(`Groups bench ${id}, joint check: ${names.length} scenario(s)`)
  for (const line of report.simulated) say(line)

  const up = {}
  up.server = new Server({ binary: needs.server, folder: place('server'), log: logTo('server') })
  up.keyring = new Keyring({ home: place('keyring'), log: logTo('keyring') })
  up.desktop = new Desktop({ home: place('desktop'), log: logTo('desktop'), keyring: up.keyring, net: { helper: needs.helper } })
  up.phone = new (half.jointPhone(Phone))({ sdk: needs.sdk, avd: needs.avd, run: id, home: place('phone'), log: logTo('emulator') })
  const { server, desktop, keyring, phone } = up
  const proxyFor = async (target) => {
    const proxy = new half.FaultProxy({ target })
    await proxy.listen()
    phone.proxy = proxy
    up.links.computer = proxy
    return proxy
  }

  async function whole() {
    await step('The desktop gets a system keyring of its own', 'bench', () => keyring.start())
    const world = fresh ? await createFreshWorld({ up, needs, step, FaultProxy: half.FaultProxy }) : await createJointWorld({ up, needs, place, step, FaultProxy: half.FaultProxy, checkout: root })
    report.android.version = phone.android
    report.offers = world.offers
    report.phoneConfirmation = half.confirmationLine?.(phone)
    if (report.phoneConfirmation) say(report.phoneConfirmation)
    if (!fresh) await pairWithFull({ world, desktop, step, proxyFor })
    try {
      await runScenarios({ names, half, world, report, say, step, desktop, server, run: id, pictures: out })
    } finally {
      report.consent = await desktop.consentAnswers().catch(() => null)
      // What a scenario noted without judging it (the phone half's world.observations), as the owner side decides on it.
      report.observations = world.observations ?? []
      for (const one of report.observations) say(`NOTED  ${one.what}: ${one.seen ? `from ${one.fromMs} to ${one.toMs} ms after the tap` : 'not seen'}, refused after ${one.refusedAfterMs} ms`)
    }
    const crashes = await phone.crashes()
    if (crashes) throw new Failed('the phone app crashed: ' + crashes.split('\n').find((line) => /Exception|signal/.test(line)))
  }

  const { error, trouble } = await session({
    ending, work: whole, longest: LONGEST,
    afterFailure: () => Promise.allSettled([desktop.picture(join(out, 'failed-desktop.png')), phone.picture(join(out, 'failed-phone.png'))]),
    cleanUp: {
      "Bea's and Cy's clients": () => Promise.all([up.b?.stop(), up.c?.stop()]),
      'the desktop app and its keyring': () => desktop.stop().finally(() => keyring.stop()),
      'the emulator': () => phone.stop(),
      'the server': () => server.stop(),
      'the fault proxies': () => Promise.all(Object.values(up.links ?? {}).map((proxy) => proxy?.close())),
    },
  })
  return close({ error, trouble, summary: (done) => jointSummary(done, report.scenarios) })
}

/** The report in a few lines: the run's own lines, then each scenario with how it ended. */
export function jointSummary(report, scenarios = []) {
  const lines = summary({ ...report, unmet: [] })
  for (const { name, result, missing, problem } of scenarios) lines.push(`${result.toUpperCase().padEnd(15)} ${name}${missing ? `: ${missing.join('; ')}` : problem ? `: ${problem}` : ''}`)
  if (scenarios.some((one) => one.result === 'not offered yet')) lines.push('A scenario that is not offered yet was not run, and the run does not count as passed.')
  return lines
}
