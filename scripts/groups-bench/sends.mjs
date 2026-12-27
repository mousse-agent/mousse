// The scenario of interrupted sends: on its way to the server either a message is lost, or the server's answer to it.
// The app cannot tell which. It has to send the same message again and the server has to take it once, whatever else is
// written meanwhile, in this Group or another, and whatever restarts.
//
// Three readings that do not depend on each other say what happened: the relay of each device (relay.mjs) notes every
// time a message was sent and what became of it, the server's own files hold what was taken, and the screens show what
// a person gets to see.
import { CHANNEL, FAULTS, seen } from './scenario.mjs'
import { differences, readGroups, readRecord } from './record.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { SIDE } from './setup.mjs'

/**
 * What is wrong with the `rows` a device shows of the channel `place`. `mine`: whether a message was written on that
 * device. A row is `waiting` while it says that it is on its way or may not have been sent.
 *
 * Every message the server has must be there once, in order, as delivered. One written here that its device has no
 * answer for must be there once as waiting. When the server does have that one, it may be there as delivered too.
 */
export function wrongIn(place, places, mine, rows) {
  const problems = []
  const quote = (text) => JSON.stringify(text)
  const unsure = place.messages.filter((message) => mine(message) && !message.confirmed)
  const delivered = rows.filter((row) => !row.waiting)
  const has = (message) => delivered.some(({ text }) => text === message.text)
  problems.push(...differences(place.messages.filter((message) => message.recorded && (!unsure.includes(message) || has(message))), delivered))
  problems.push(...differences(unsure, rows.filter((row) => row.waiting)).map((problem) => 'not confirmed yet: ' + problem))
  for (const { text } of delivered) if (unsure.some((message) => message.text === text && !message.recorded)) problems.push(`${quote(text)} is shown as sent, and the server does not have it`)
  for (const { text, visible } of rows) {
    if (visible === false) problems.push(`${quote(text)} is out of sight`)
    const home = places.find((other) => other !== place && other.messages.some((message) => message.text === text))
    if (home) problems.push(`${quote(text)} belongs in ${home.called}`)
  }
  return problems
}

/**
 * What is wrong with the `rows` that the server's files hold of the channel `place`, where `sends` are all times that a
 * message went through a relay: every message has one ID from its first try on, and that is the one the server took.
 */
export function wrongInRecord(place, places, rows, sends) {
  const problems = differences(place.messages.filter(({ recorded }) => recorded), rows)
  for (const { text, id } of rows) {
    const home = places.find((other) => other !== place && other.messages.some((message) => message.text === text))
    if (home) problems.push(`${JSON.stringify(text)} belongs in ${home.called}`)
    if (sends.some((send) => send.text === text && send.id !== id)) problems.push(`${JSON.stringify(text)} has another ID than when it was sent`)
  }
  return problems
}

/** What became of each message that was lost at least once, for the report. */
export const lostSends = (ways) =>
  Object.values(ways).flatMap(({ device, sends }) =>
    [...new Set(sends.filter(({ lost }) => lost).map(({ text }) => text))].map((text) => {
      const tries = sends.filter((send) => send.text === text)
      return { text, device, ids: [...new Set(tries.map(({ id }) => id))], tries: tries.map(({ lost, seq }) => ({ lost, seq })) }
    })
  )

/**
 * `groups`, `ways`: from setup.mjs. `remark(text)` keeps what an app did that is no failure of a check and that somebody
 * should know. The rest is as in scenario.mjs.
 */
export async function interruptedSends({ server, desktop, jo, tablet, groups, ways, run, fault, step, picture, remark }) {
  const [tide, reef] = groups
  const places = [[tide, CHANNEL], [tide, SIDE], [reef, CHANNEL]].map(([group, channel]) => ({ group, channel, called: `${group.name} #${channel}`, messages: [] }))
  const [main, side, other] = places
  const at = ({ group, channel }) => ({ group: group.name, channel })
  const gone = []
  const everything = () => places.flatMap(({ messages }) => messages)
  const breaks = (act) => step('FAULT: ' + FAULTS[fault].what, 'bench', act)

  // The two seats, used alike. `fresh` is what a person does to see what is new.
  const minas = {
    app: true, who: 'Mina', device: 'desktop', the: 'the desktop', The: 'The desktop', seenBy: 'desktop screen', way: ways.desktop, saysIds: true,
    open: ({ group, channel }) => desktop.openChannel(group.name, channel),
    fresh: (place) => minas.open(place),
    look: async ({ group, channel }) => ((await desktop.shows(group.name, channel)) ? desktop.transcript() : null),
    write: ({ channel }, text) => desktop.write(channel, text),
    retry: ({ rows }) => desktop.retry([...rows][0]),
    close: () => desktop.stop(3000),
    start: async () => {
      await desktop.start()
      await desktop.click('Chats')
    }
  }
  // On the managed server Jo's seat has no app. What it does with a lost message is the bench's own doing.
  const jos = {
    app: jo.seenBy === 'phone screen', who: 'Jo', device: jo.device, the: jo.called.replace(/^The /, 'the '), The: jo.called, seenBy: jo.seenBy, way: ways.jo,
    open: ({ group, channel }) => jo.openChannel(channel, group.name),
    fresh: async ({ group, channel }) => (jo.reopenChannel ? jo.reopenChannel(channel, group.name) : jo.openChannel(channel, group.name)),
    look: () => jo.chat(),
    write: (_, text, lost) => (lost ? jo.tryToWrite(text) : jo.write(text)),
    retry: () => jo.retry(),
    close: () => jo.closeApp(),
    start: () => jo.openApp()
  }

  const shows = (seat, place, { fresh = false, ms = 30_000 } = {}) =>
    step(`${seat.The} shows ${place.called}${fresh ? ', opened again' : ''}`, seat.seenBy, async () => {
      if (fresh) {
        await seat.fresh(place)
        seat.at = place
      }
      const rows = await seen(`${place.called} on ${seat.the}`, ms, async () => (await seat.look(place))?.map((row) => ({ ...row, sender: row.sender === 'You' ? seat.who : row.sender })), (rows) => wrongIn(place, places, (message) => message.seat === seat, rows))
      for (const { text, row, id, waiting, says } of rows) {
        const message = everything().find((one) => one.text === text)
        const twice = rows.filter((other) => other.text === text).length > 1
        // The app's own name for the row, for as long as this window is open. While the message is there twice, the row of
        // what was written here is the one that waits. The other is the server's copy.
        if (row && message.seat === seat && (waiting || !twice)) (message.rows ??= new Set()).add(row)
        if (message.rows?.size > 1) throw new Failed(`on ${seat.the} ${JSON.stringify(text)} became another row while it was sent`)
        if (id && !waiting) message.shown = id
        if (seat.app && waiting && twice) remark(`While its answer was lost, ${seat.the} showed a message of its own twice: as delivered, and as "${says ?? 'on its way'}".`)
      }
      return rows.map(({ sender, text, waiting, says }) => ({ place: place.called, sender, text, ...(waiting && { notConfirmed: says ?? 'on its way' }) }))
    })
  // Every message box of a #general looks the same, so the bench keeps in mind which one is in front of it.
  const open = async (seat, place) => {
    await seat.open(place)
    seat.at = place
  }
  const opens = (seat, place) => step(`${seat.The} opens ${place.called}`, seat.seenBy, () => open(seat, place))

  let written = 0
  /** `lost`: which part of it the relay loses, `behind`: it waits for one that is lost. */
  const writes = (seat, place, { lost, behind = false } = {}) => {
    const message = { seat, sender: seat.who, device: place.group.devices[seat.device], recorded: !behind && lost !== 'request', confirmed: !behind && !lost }
    // Its number, its place and the run's name make every message one of a kind.
    message.text = `Message ${++written} from ${seat.who} to ${place.group.name}${place === side ? ` ${SIDE}` : ''}, run ${run}`
    return step(`${seat.who} writes in ${place.called} on ${seat.the}`, seat.seenBy, async () => {
      if (seat.at !== place) throw new Error('the bench has another channel open')
      // Before it is written: from its first moment on it may be seen.
      place.messages.push(message)
      await seat.write(place, message.text, lost)
      return [{ place: place.called, sender: seat.who, text: message.text }]
    }).then(() => message)
  }
  const loses = (seat, part, place) =>
    step(`FROM HERE ${part === 'request' ? `what ${seat.the} sends to ${place.group.name} is lost before the server` : `the server's answers to what ${seat.the} sends to ${place.group.name} are lost`}`, 'bench', () => seat.way.lose(part, place.group.group))
  const mends = (seat, ...messages) =>
    step(`FROM HERE nothing ${seat.the} sends is lost any more`, 'bench', () => {
      if (fault !== 'never-mended') seat.way.mend()
      for (const message of messages) message.recorded = message.confirmed = true
    })
  /** The relay has lost that part of the message `times` times, always of the same message. */
  const lost = (seat, message, part, times) =>
    step(`${seat.The} has sent ${times === 1 ? 'it' : `it ${times} times or more, as one message`}, and ${part === 'request' ? 'the server got none' : 'got no answer'}`, 'relay', async () => {
      const tries = await until(`${times} lost tries of ${seat.the}`, 25_000, () => {
        const tries = seat.way.of(message.text)
        return tries.length >= times ? tries : undefined
      })
      if (tries.some((one) => one.lost !== part)) throw new Failed(`the relay did not lose the ${part}`)
      if (part === 'answer' && tries.some(({ seq }) => seq !== tries[0].seq)) throw new Failed('the server gave the same message two numbers')
      oneMessage(tries)
    })
  const oneMessage = (tries) => {
    if (new Set(tries.map(({ id, digest }) => id + digest)).size !== 1) throw new Failed('it was sent again as another message')
  }
  const retries = (seat, message) => step(seat.app ? `${seat.who} presses Retry on ${seat.the}` : `The bench sends it again with ${seat.the}`, seat.seenBy, () => seat.retry(message))

  const readAll = () => {
    const known = readGroups(server.data)
    if (known.join() !== groups.map(({ group }) => group).sort().join()) throw new Failed('the server has other Groups than those of this run')
    return places.map((place) => ({ place, rows: readRecord(server.data, place.group.group, place.group.channels[place.channel], places.filter(({ group }) => group === place.group).map(({ group, channel }) => group.channels[channel])) }))
  }
  const inRecord = (when) =>
    step(`The server's files hold what they should, ${when}`, 'server record', () => {
      const sends = Object.values(ways).flatMap((way) => way.sends)
      const all = readAll()
      const problems = all.flatMap(({ place, rows }) => wrongInRecord(place, places, rows, sends).map((problem) => `${place.called}: ${problem}`))
      if (problems.length) throw new Failed(`in the server's files: ${problems.join('; ')}`)
      return all.flatMap(({ place, rows }) => rows.map(({ seq, id, sender, text, device }) => ({ place: place.called, seq, id, sender, text, device: Object.keys(place.group.devices).find((name) => place.group.devices[name] === device) })))
    })
  /** The message is one from its first try to its row on the desktop. */
  const same = (...messages) =>
    step('What was sent again is the message the server has, with one ID', 'relay', () => {
      const all = readAll().flatMap(({ rows }) => rows)
      for (const { seat, text, shown } of messages) {
        const tries = seat.way.of(text)
        oneMessage(tries)
        const held = all.filter((row) => row.text === text)
        if (held.length !== 1) throw new Failed(`the server has ${JSON.stringify(text)} ${held.length} times`)
        if (held[0].id !== tries[0].id) throw new Failed(`the server has ${JSON.stringify(text)} under another ID`)
        if (shown && shown !== held[0].id) throw new Failed(`${JSON.stringify(text)} has another ID on the desktop than in the server's files`)
        if (seat.saysIds && !shown) throw new Failed(`the desktop was never seen with ${JSON.stringify(text)} as delivered`)
      }
    })

  // 1. Everything works, in each place and from each device.
  await opens(minas, main)
  await step(`${jos.The} opens ${other.called}`, jos.seenBy, async () => {
    // A native client runs since it joined.
    if (jos.app) await jos.start()
    await open(jos, other)
  })
  await writes(minas, main)
  await writes(jos, other)
  await shows(jos, other)
  await step('Mina writes on the second device too', 'native client', async () => {
    for (const place of [side, main]) {
      const message = { sender: 'Mina', device: place.group.devices['second device'], recorded: true, confirmed: true, text: `Message ${++written} from Mina to ${place.group.name}${place === side ? ` ${SIDE}` : ''}, run ${run}` }
      await tablet.write(message.text, at(place))
      place.messages.push(message)
    }
  })
  await shows(minas, main)
  await opens(jos, main)
  await shows(jos, main)
  await inRecord('before anything is lost')

  // 2. The desktop's message does not reach the server. Meanwhile the other Group works, and what is written behind the
  // lost message waits for it.
  await loses(minas, 'request', main)
  const first = await writes(minas, main, { lost: 'request' })
  const behind = await writes(minas, main, { behind: true })
  await lost(minas, first, 'request', 2)
  await inRecord('without the lost message')
  await shows(minas, main)
  await picture('request-lost', ['desktop'])
  if (fault === 'other-group') await breaks(() => tablet.write(first.text, at(other)))
  await opens(minas, other)
  await writes(minas, other)
  await shows(minas, other)
  await opens(minas, main)
  await mends(minas, first, behind)
  await shows(minas, main)
  await inRecord('once it got through')
  await same(first, behind)
  await shows(jos, main, { fresh: true })

  // 3. The server has the desktop's message, and its answer is lost. This time in the other Group.
  await opens(minas, other)
  await loses(minas, 'answer', other)
  const unanswered = await writes(minas, other, { lost: 'answer' })
  await lost(minas, unanswered, 'answer', 2)
  if (fault === 'sent-twice') await breaks(() => tablet.write(unanswered.text, at(other)))
  await inRecord('with the message whose answer was lost')
  await shows(minas, other)
  await picture('answer-lost', ['desktop'])
  await opens(minas, side)
  await writes(minas, side)
  await shows(minas, side)
  await opens(minas, other)
  await mends(minas, unanswered)
  await shows(minas, other)
  await writes(minas, other)
  await shows(minas, other)
  await inRecord('once the answer came')
  await same(unanswered)

  // 4. The same two on Jo's side, where the person has to ask for another try.
  await opens(jos, other)
  await shows(jos, other)
  await loses(jos, 'request', other)
  const third = await writes(jos, other, { lost: 'request' })
  await shows(jos, other)
  await picture('request-lost', ['phone'])
  await retries(jos)
  await lost(jos, third, 'request', 2)
  await inRecord('without the message Jo could not send')
  await opens(jos, main)
  await writes(jos, main)
  await shows(jos, main)
  await opens(jos, other)
  await shows(jos, other)
  await mends(jos, third)
  await retries(jos)
  await shows(jos, other)
  await writes(jos, other)
  await shows(jos, other)
  await shows(minas, other)
  await same(third)

  // Meanwhile the desktop goes on without an answer in the other Group, until it gives up and leaves it to the person.
  await opens(minas, other)
  await loses(minas, 'answer', other)
  const given = await writes(minas, other, { lost: 'answer' })
  await shows(minas, other)
  await opens(jos, main)
  await loses(jos, 'answer', main)
  const fourth = await writes(jos, main, { lost: 'answer' })
  await lost(jos, fourth, 'answer', 1)
  await inRecord("with Jo's message whose answer was lost")
  await shows(jos, main)
  await opens(minas, main)
  await shows(minas, main)
  await shows(jos, main, { fresh: true })
  await picture('answer-lost', ['phone'])
  await retries(jos)
  await lost(jos, fourth, 'answer', 2)
  await shows(jos, main)
  await mends(jos, fourth)
  await retries(jos)
  await shows(jos, main)
  await writes(jos, main)
  await shows(jos, main)
  await shows(minas, main)
  await inRecord('after both were sent again')
  await same(fourth)
  await opens(minas, other)
  await step('The desktop says that the message may not have been sent', 'desktop screen', () =>
    until('"May not have been sent" on the desktop', 40_000, async () => (await desktop.transcript())?.some(({ text, says }) => text === given.text && says === 'May not have been sent') || undefined))
  await lost(minas, given, 'answer', 3)
  await shows(minas, other)
  await picture('given-up', ['desktop'])
  await mends(minas, given)
  await retries(minas, given)
  await shows(minas, other)
  await inRecord('after the desktop was asked to try again')
  await same(given)

  // 5. Something restarts before the message got through, or before its answer came.
  await opens(minas, main)
  await loses(minas, 'request', main)
  const waiting = await writes(minas, main, { lost: 'request' })
  await lost(minas, waiting, 'request', 1)
  await step('The server stops', 'bench', () => server.stop())
  await inRecord('while it is stopped')
  await step('The desktop says it lost the server', 'desktop screen', () => until('"Reconnecting" on the desktop', 20_000, async () => (await desktop.reconnecting()) || undefined))
  await step('The server starts again', 'bench', () => server.start())
  await mends(minas, waiting)
  await shows(minas, main)
  await inRecord('after its restart')
  await same(waiting)

  // Both apps keep a message that is not confirmed in memory alone. So one the server has is simply there after the start,
  // and one it does not have is gone.
  for (const [seat, part, place] of [[minas, 'answer', other], [minas, 'request', main], [jos, 'answer', main], [jos, 'request', other]]) {
    await opens(seat, place)
    await loses(seat, part, place)
    const message = await writes(seat, place, { lost: part })
    await lost(seat, message, part, 1)
    await step(`${seat.The === 'The desktop' ? 'The desktop app' : seat.The} closes with that message, and starts again`, seat.seenBy, async () => {
      await seat.close()
      seat.way.mend()
      for (const message of everything()) message.rows = undefined
      if (part === 'answer') message.confirmed = true
      else {
        place.messages.splice(place.messages.indexOf(message), 1)
        gone.push(message)
      }
      await seat.start()
      await open(seat, place)
    })
    await shows(seat, place)
    if (seat.app && part === 'request') remark(`A message that had not reached the server was gone from ${seat.the} once the app had closed, and was never sent.`)
    await writes(seat, place)
    await shows(seat, place)
  }

  // Once more everywhere, a moment later: nothing came twice, and nothing went to another place.
  await sleep(2000)
  for (const place of places) {
    await opens(minas, place)
    await shows(minas, place)
    await shows(jos, place, { fresh: true })
    await step(`Mina's second device reads ${place.called}`, 'native client', () =>
      seen(`${place.called} on the second device`, 20_000, () => tablet.messages(at(place)), (rows) => wrongIn(place, places, () => false, rows)).then((rows) => rows.map(({ sender, text }) => ({ place: place.called, sender, text }))))
  }
  await step('What was gone after a restart was never sent later', 'relay', () => {
    for (const { seat, text } of gone) if (seat.way.of(text).some(({ lost }) => !lost)) throw new Failed(`${JSON.stringify(text)} was sent after all`)
  })
  await picture('end')
  await step('The server stops', 'bench', () => server.stop())
  await inRecord('at the end')
  return everything().length
}
