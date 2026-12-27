// The first scenario: two people write to each other from the two real apps on a private server, a third device reads
// and writes along, the server and the phone app restart, and they write again.
//
// Who is who: Mina has the desktop app and a second device (the native client, no app). Jo has the phone app.
import { differences } from './record.mjs'
import { Failed, sleep, until } from './lib.mjs'

export const GROUP = 'Tide bench'
export const CHANNEL = 'general'
export const FAULTS = {
  'phone-cut-off': 'the phone cannot reach the server when the first message is sent',
  'lost-history': 'the server comes back with the files it had before the first message'
}

/**
 * `parts`: the started server, desktop, phone and second device, with `devices` (public keys) and `record()`, what the
 * server's own files hold. `step(name, seenBy, work)` runs, times and reports one step. `picture(name)` keeps both screens.
 */
export async function conversation({ server, desktop, phone, tablet, devices, record, run, fault, step, picture }) {
  const sent = []
  const own = (name) => (rows) => rows?.map((row) => ({ ...row, sender: row.sender === 'You' ? name : row.sender }))

  /** Waits until a place shows exactly what was sent so far, then gives what it showed. */
  async function shows(where, ms, look) {
    let rows
    let problems
    await until(where, ms, async () => {
      rows = await look()
      problems = rows ? differences(sent, rows) : ['no chat is open']
      for (const row of rows ?? []) if (row.waiting || row.visible === false) problems.push(`${JSON.stringify(row.text)} is ${row.waiting ? 'not confirmed' : 'out of sight'}`)
      return problems.length ? undefined : true
    }, 300).catch((error) => {
      throw new Failed(problems?.length ? `${where}: ${problems.join('; ')}` : error.message)
    })
    return rows.map(({ sender, text }) => ({ sender, text }))
  }

  const onDesktop = () => step('The desktop shows every message', 'desktop screen', () => shows('on the desktop', 30_000, async () => own('Mina')(await desktop.transcript())))
  // On a private server the phone has no live updates yet: a person sees what is new when they open the channel again.
  const onPhone = (reopen = true) =>
    step(`The phone shows every message${reopen ? ', the channel opened again' : ''}`, 'phone screen', async () => {
      if (reopen) await phone.reopenChannel(CHANNEL)
      return shows('on the phone', 40_000, async () => own('Jo')(await phone.transcript()))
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
  const fromPhone = () => write('Jo', 'phone', 'phone screen', (text) => phone.write(text))
  const fromTablet = () => write('Mina', 'second device', 'native client', (text) => tablet.write(text))

  await step('The desktop opens the channel', 'desktop screen', () => desktop.openChannel(GROUP, CHANNEL))
  await step('The phone opens the channel', 'phone screen', async () => {
    await phone.openApp()
    await phone.openChannel(CHANNEL)
  })
  if (fault === 'phone-cut-off') await step('FAULT: ' + FAULTS[fault], 'bench', () => phone.disconnect())

  await fromDesktop()
  await onDesktop()
  await onPhone()
  await fromPhone()
  await onPhone(false)
  await onDesktop()
  await fromTablet()
  await onDesktop()
  await onPhone()
  await onTablet()
  await inRecord('while it runs')
  await picture('before-restart')

  await step('The server stops and the phone app closes', 'bench', async () => {
    await phone.closeApp()
    await server.stop()
  })
  await inRecord('while it is stopped')
  await step('The desktop says it lost the server', 'desktop screen', () => until('"Reconnecting" on the desktop', 30_000, async () => ((await desktop.reconnecting()) ? true : undefined)))
  await picture('server-away', ['desktop'])
  if (fault === 'lost-history') await step('FAULT: ' + FAULTS[fault], 'bench', () => server.putCopyBack())
  await step('The server starts again', 'bench', () => server.start())
  await inRecord('after its restart')
  await step('The desktop is connected again by itself', 'desktop screen', () => until('no "Reconnecting" on the desktop', 60_000, async () => ((await desktop.reconnecting()) ? undefined : true)))
  await onDesktop()

  await fromDesktop()
  await onDesktop()
  await step('The phone app starts again and opens the channel', 'phone screen', async () => {
    await phone.openApp()
    await phone.openChannel(CHANNEL)
  })
  await onPhone(false)
  await fromPhone()
  await onDesktop()

  // Once more everywhere, a moment later: nothing came twice.
  await sleep(2000)
  await onDesktop()
  await onPhone()
  await onTablet()
  await picture('end')
  await step('The server stops', 'bench', () => server.stop())
  await inRecord('at the end')
  return sent.length
}
