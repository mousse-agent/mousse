// The scenario: two people write to each other from the two real apps on one server, a third device reads and writes
// along, the server and Jo's app restart, and they write again.
//
// Who is who: Mina has the desktop app and a second device (the native client, no app). Jo has the phone app, or on the
// managed server, whose address the phone app refuses, a native client in its place (setup.mjs).
import { differences } from './record.mjs'
import { Failed, sleep, until } from './lib.mjs'

export const GROUP = 'Tide bench'
export const CHANNEL = 'general'
/** Each with the kinds of server it is for. `sends`: it belongs to the scenario of interrupted sends (sends.mjs). */
export const FAULTS = {
  'phone-cut-off': { what: 'the phone cannot reach the server when the first message is sent', on: ['private'] },
  'lost-history': { what: 'the server comes back with the files it had before the first message', on: ['private', 'managed'] },
  'old-passes': { what: 'when the server starts again, Plus still gives passes for its earlier start', on: ['managed'] },
  'never-mended': { what: "the desktop's messages go on being lost when the bench takes the way for mended", on: ['private', 'managed'], sends: true },
  'sent-twice': { what: 'words whose answer was lost are sent again as a new message', on: ['private', 'managed'], sends: true },
  'other-group': { what: 'the words of a message for one Group are written in the other', on: ['private', 'managed'], sends: true }
}

/** Waits until `look` gives rows with which `wrong` finds no problem, then gives them. */
export async function seen(where, ms, look, wrong) {
  let rows
  let problems
  await until(where, ms, async () => {
    rows = await look()
    problems = rows ? wrong(rows) : ['no chat is open']
    return problems.length ? undefined : true
  }, 300).catch((error) => {
    throw new Failed(problems?.length ? `${where}: ${problems.join('; ')}` : error.message)
  })
  return rows
}

/**
 * `parts`: the started server, desktop, Jo's app and second device, with `devices` (public keys) and `record()`, what the
 * server's own files hold. `step(name, seenBy, work)` runs, times and reports one step. `picture(name)` keeps both screens.
 */
export async function conversation({ server, plus, desktop, jo, tablet, devices, record, run, fault, step, picture }) {
  const sent = []
  const where = jo.called.replace(/^The /, 'the ')
  const own = (name) => (rows) => rows?.map((row) => ({ ...row, sender: row.sender === 'You' ? name : row.sender }))

  /** Waits until a place shows exactly what was sent so far, then gives what it showed. */
  async function shows(where, ms, look) {
    const rows = await seen(where, ms, look, (rows) => {
      const problems = differences(sent, rows)
      for (const row of rows) if (row.waiting || row.visible === false) problems.push(`${JSON.stringify(row.text)} is ${row.waiting ? 'not confirmed' : 'out of sight'}`)
      return problems
    })
    return rows.map(({ sender, text }) => ({ sender, text }))
  }

  const onDesktop = () => step('The desktop shows every message', 'desktop screen', () => shows('on the desktop', 30_000, async () => own('Mina')(await desktop.transcript())))
  // The phone has no live updates yet: a person sees what is new when they open the channel again.
  const onJos = (reopen = !!jo.reopenChannel) =>
    step(`${jo.called} shows every message${reopen ? ', the channel opened again' : ''}`, jo.seenBy, async () => {
      if (reopen) await jo.reopenChannel(CHANNEL)
      return shows('on ' + where, 40_000, async () => own('Jo')(await jo.transcript()))
    })
  const onTablet = () => step("Mina's second device reads every message", 'native client', () => shows('on the second device', 20_000, () => tablet.messages()))
  const inRecord = (when) =>
    step(`The server's files hold every message, ${when}`, 'server record', async () => {
      const rows = record()
      const problems = differences(sent, rows)
      if (problems.length) throw new Failed(`in the server's files: ${problems.join('; ')}`)
      return rows.map(({ seq, sender, text, device }) => ({ seq, sender, text, device: Object.keys(devices).find((name) => devices[name] === device) }))
    })
  const write = (sender, device, how, work) => {
    // Its number and the run's name make every message one of a kind.
    const text = `Message ${sent.length + 1} from ${sender}, run ${run}`
    return step(`${sender} writes on the ${device}`, how, async () => {
      await work(text)
      sent.push({ sender, text, device: devices[device] })
      return [{ sender, text }]
    })
  }
  const fromDesktop = () => write('Mina', 'desktop', 'desktop screen', (text) => desktop.write(CHANNEL, text))
  const fromJo = () => write('Jo', jo.device, jo.seenBy, (text) => jo.write(text))
  const fromTablet = () => write('Mina', 'second device', 'native client', (text) => tablet.write(text))

  await step('The desktop opens the channel', 'desktop screen', () => desktop.openChannel(GROUP, CHANNEL))
  if (jo.seenBy === 'phone screen')
    await step('The phone opens the channel', jo.seenBy, async () => {
      await jo.openApp()
      await jo.openChannel(CHANNEL)
    })
  const breaks = (act) => step('FAULT: ' + FAULTS[fault].what, 'bench', act)
  if (fault === 'phone-cut-off') await breaks(() => jo.disconnect())

  await fromDesktop()
  await onDesktop()
  await onJos()
  await fromJo()
  await onJos(false)
  await onDesktop()
  await fromTablet()
  await onDesktop()
  await onJos()
  await onTablet()
  await inRecord('while it runs')
  await picture('before-restart')

  await step(`The server stops and ${where} closes`, 'bench', async () => {
    await jo.closeApp()
    await server.stop()
  })
  await inRecord('while it is stopped')
  await step('The desktop says it lost the server', 'desktop screen', () => until('"Reconnecting" on the desktop', 30_000, async () => ((await desktop.reconnecting()) ? true : undefined)))
  await picture('server-away', ['desktop'])
  if (fault === 'lost-history') await breaks(() => server.putCopyBack())
  if (fault === 'old-passes') await breaks(() => plus.keepBoot())
  await step('The server starts again', 'bench', () => server.start())
  await inRecord('after its restart')
  await step('The desktop is connected again by itself', 'desktop screen', () => until('the open channel without "Reconnecting" on the desktop', 60_000, async () => ((await desktop.transcript()) && !(await desktop.reconnecting()) ? true : undefined)))
  await onDesktop()

  await fromDesktop()
  await onDesktop()
  await step(`${jo.called} starts again and opens the channel`, jo.seenBy, async () => {
    await jo.openApp()
    await jo.openChannel(CHANNEL)
  })
  await onJos(false)
  await fromJo()
  await onDesktop()

  // Once more everywhere, a moment later: nothing came twice.
  await sleep(2000)
  await onDesktop()
  await onJos()
  await onTablet()
  await picture('end')
  await step('The server stops', 'bench', () => server.stop())
  await inRecord('at the end')
  return sent.length
}
