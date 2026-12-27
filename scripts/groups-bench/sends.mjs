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

/** What the Groups plan asks of the apps here and this scenario looks for, each with the issue about it. */
export const REQUIREMENTS = {
  once: { requirement: 'A message is on the screen once, also while its answer is lost', plan: 'section 2, Messages: never twice', issue: 'https://github.com/mousse-agent/mousse/issues/4267' },
  kept: { requirement: 'A message that has not reached the server is still there after the app has ended, and is sent then', plan: 'section 11.5: reopen to the same work, retry in order using stable IDs', issue: 'https://github.com/mousse-agent/mousse/issues/4268' }
}

const quote = (text) => JSON.stringify(text)
const foreign = (place, places, rows) =>
  rows.flatMap(({ text }) => {
    const home = places.find((other) => other !== place && other.messages.some((message) => message.text === text))
    return home ? [`${quote(text)} belongs in ${home.called}`] : []
  })
/** The rows without those of a message that an app has lost (`missing`). It may still come late, but once at the most. */
function withoutMissing(place, rows, problems) {
  const missing = place.messages.filter((message) => message.missing).map(({ text }) => text)
  for (const text of missing) {
    const times = rows.filter((row) => row.text === text).length
    if (times > 1) problems.push(`${times} times: ${quote(text)}`)
  }
  return rows.filter(({ text }) => !missing.includes(text))
}

/**
 * The messages of this device that the server has, that got no answer, and that are on its screen twice: once as
 * delivered and once as not confirmed. No app should do that (`REQUIREMENTS.once`).
 */
export function twiceIn(place, mine, rows) {
  const times = (text, waiting) => rows.filter((row) => row.text === text && !!row.waiting === waiting).length
  return place.messages.filter((message) => mine(message) && message.recorded && !message.confirmed && times(message.text, true) === 1 && times(message.text, false) === 1)
}

/**
 * What is wrong with the `rows` a device shows of the channel `place`. `mine`: whether a message was written on that
 * device. A row is `waiting` while it says that it is on its way or may not have been sent.
 *
 * Every message the server has must be there, and every one written here, all in one order: that in which they were
 * written. A message is there as delivered once its device had the answer, and never while the server does not have it.
 * Between the two either is right: the device may have learned of it in another way.
 *
 * `twiceIn` says which messages are there twice for want of an answer. They are no problem here, as long as each of the
 * two rows would be in its place without the other.
 */
export function wrongIn(place, places, mine, rows) {
  const problems = []
  const known = withoutMissing(place, rows, problems)
  const expected = place.messages.filter((message) => !message.missing && (message.recorded || mine(message)))
  const twice = twiceIn(place, mine, known).map(({ text }) => text)
  for (const without of twice.length ? [true, false] : [undefined])
    problems.push(...differences(expected, known.filter((row) => !twice.includes(row.text) || !!row.waiting !== without)))
  for (const { text, waiting, says } of known) {
    const message = expected.find((one) => one.text === text)
    if (waiting && message && (message.confirmed || !mine(message))) problems.push(`${quote(text)} is not confirmed (${says ?? 'on its way'})`)
    if (!waiting && message && !message.recorded) problems.push(`${quote(text)} is shown as sent, and the server does not have it`)
  }
  for (const { text, visible } of rows) if (visible === false) problems.push(`${quote(text)} is out of sight`)
  return [...new Set([...problems, ...foreign(place, places, rows)])]
}

/**
 * What is wrong with the `rows` that the server's files hold of the channel `place`. `sends`: every time a message went
 * through a relay, taken before the files were read. All tries of a message must be one message, with one ID and the
 * same signed words, and the files must hold that one. Each answer that gave a number must give the one it has there,
 * however late the try was. A try without a number says nothing about the server.
 */
export function wrongInRecord(place, places, rows, sends) {
  const problems = []
  problems.push(...differences(place.messages.filter(({ recorded, missing }) => recorded && !missing), withoutMissing(place, rows, problems)))
  for (const { text } of place.messages) {
    const tries = sends.filter((send) => send.text === text)
    const row = rows.find((one) => one.text === text)
    if (new Set(tries.map(({ id }) => id)).size > 1) problems.push(`${quote(text)} was sent again under another ID`)
    if (new Set(tries.map(({ digest }) => digest)).size > 1) problems.push(`${quote(text)} was sent again with other signed words`)
    if (row && tries.some(({ id }) => id !== row.id)) problems.push(`${quote(text)} has another ID than when it was sent`)
    if (row && tries.some(({ digest }) => digest !== row.digest)) problems.push(`${quote(text)} has other signed words than when it was sent`)
    for (const { seq, answerFor } of tries) {
      if (answerFor) problems.push(`${quote(text)} was answered with the ID of another message`)
      if (seq === null || seq === undefined) continue
      if (!row) problems.push(`${quote(text)} was answered with number ${seq}, and is not there`)
      else if (seq !== row.seq) problems.push(`${quote(text)} was answered with number ${seq}, and has number ${row.seq}`)
    }
  }
  return [...new Set([...problems, ...foreign(place, places, rows)])]
}

/** What became of each message that was lost at least once, for the report. */
export const lostSends = (ways) =>
  Object.values(ways).flatMap(({ device, sends }) =>
    [...new Set(sends.filter(({ lost }) => lost).map(({ text }) => text))].map((text) => {
      const tries = sends.filter((send) => send.text === text)
      return { text, device, ids: [...new Set(tries.map(({ id }) => id))], tries: tries.map(({ lost, seq }) => ({ lost, seq })) }
    })
  )

/** How long the bench waits for something that may never come, or that has no end to wait for. */
const WAITS = {
  /** A message that is not on the screen and not sent for so long after the app's start is gone. */
  gone: 15_000,
  /** The desktop app gives up after 30 seconds. */
  givesUp: 40_000,
  recovers: 60_000,
  /** Before the last look everywhere. */
  settles: 2000
}

/**
 * `groups`, `ways`: from setup.mjs. `unmet` gets each requirement that an app does not meet, with what was seen. Such a
 * thing does not end the scenario, so one run shows them all. Anything else that is wrong ends it at once. The rest is
 * as in scenario.mjs. Gives how many messages were `written` and how many `arrived`.
 */
export async function interruptedSends({ server, desktop, jo, tablet, groups, ways, run, fault, step, picture, unmet }) {
  const [tide, reef] = groups
  const places = [[tide, CHANNEL], [tide, SIDE], [reef, CHANNEL]].map(([group, channel]) => ({ group, channel, called: `${group.name} #${channel}`, messages: [] }))
  const [main, side, other] = places
  const at = ({ group, channel }) => ({ group: group.name, channel })
  const everything = () => places.flatMap(({ messages }) => messages)
  const breaks = (act) => step('FAULT: ' + FAULTS[fault].what, 'bench', act)

  // The two seats, used alike. `fresh` is what a person does to see what is new.
  const minas = {
    app: true, who: 'Mina', device: 'desktop', the: 'the desktop', The: 'The desktop', seenBy: 'desktop screen', way: ways.desktop, saysIds: true,
    open: ({ group, channel }) => desktop.openChannel(group.name, channel),
    fresh: (place) => minas.open(place),
    look: async ({ group, channel }) => ((await desktop.shows(group.name, channel)) ? desktop.transcript() : null),
    write: ({ channel }, text) => desktop.write(channel, text),
    retry: ({ row }) => desktop.retry(row),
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

  const misses = (which, seat, message, seen) => {
    const { requirement, plan, issue } = REQUIREMENTS[which]
    if (!unmet.some((one) => one.issue === issue && one.device === seat.way.device && one.message === message.text)) unmet.push({ requirement, plan, issue, device: seat.way.device, message: message.text, seen })
  }
  const written = (seat) => (message) => message.seat === seat
  /** One look at the open chat, or null while it is not open. A message that is there twice is noted in every look. */
  const look = async (seat, place) => {
    const rows = (await seat.look(place))?.map((row) => ({ ...row, sender: row.sender === 'You' ? seat.who : row.sender }))
    for (const message of rows ? twiceIn(place, written(seat), rows) : []) {
      if (!seat.app) throw new Failed(`${quote(message.text)} is there twice on ${seat.the}, which is no app`)
      misses('once', seat, message, `Both as delivered and as "${rows.find((row) => row.waiting && row.text === message.text).says ?? 'on its way'}"`)
    }
    return rows
  }
  const told = (place, rows) => rows.map(({ sender, text, waiting, says }) => ({ place: place.called, sender, text, ...(waiting && { notConfirmed: says ?? 'on its way' }) }))

  const shows = (seat, place, { fresh = false, ms = 30_000 } = {}) =>
    step(`${seat.The} shows ${place.called}${fresh ? ', opened again' : ''}`, seat.seenBy, async () => {
      if (fresh) {
        await seat.fresh(place)
        seat.at = place
      }
      const rows = await seen(`${place.called} on ${seat.the}`, ms, () => look(seat, place), (rows) => wrongIn(place, places, written(seat), rows))
      for (const { text, row, id, waiting } of rows) {
        const message = everything().find((one) => one.text === text)
        const twice = rows.filter((other) => other.text === text).length > 1
        // The app's own name for the row, for as long as this window is open. While the message is there twice, the row of
        // what was written here is the one that waits. The other is the server's copy.
        if (row && message.seat === seat && (waiting || !twice)) (message.rows ??= new Set()).add(row)
        if (message.rows?.size > 1) throw new Failed(`on ${seat.the} ${quote(text)} became another row while it was sent`)
        if (id && !waiting) message.shown = id
      }
      return told(place, rows)
    })
  // Every message box of a #general looks the same, so the bench keeps in mind which one is in front of it.
  const open = async (seat, place) => {
    await seat.open(place)
    seat.at = place
  }
  const opens = (seat, place) => step(`${seat.The} opens ${place.called}`, seat.seenBy, () => open(seat, place))

  let count = 0
  /** `lost`: which part of it the relay loses, `behind`: it waits for one that is lost. */
  const writes = (seat, place, { lost, behind = false } = {}) => {
    const message = { seat, place, sender: seat.who, device: place.group.devices[seat.device], recorded: !behind && lost !== 'request', confirmed: !behind && !lost }
    // Its number, its place and the run's name make every message one of a kind.
    message.text = `Message ${++count} from ${seat.who} to ${place.group.name}${place === side ? ` ${SIDE}` : ''}, run ${run}`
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
  /**
   * The relay has lost that part of the message `times` times, or `must` times when no more come within a moment: a
   * device that learns in another way that the server has its message need not ask again.
   */
  const lost = (seat, message, part, times, must = times) =>
    step(`${seat.The} has sent it, and ${part === 'request' ? 'the server got none' : 'got no answer'}`, 'relay', async () => {
      const enough = (tries) => () => (seat.way.of(message.text).length >= tries ? true : undefined)
      await until(`${must} lost tries of ${seat.the}`, 25_000, enough(must))
      if (times > must) await until('further tries', 5000, enough(times)).catch(() => {})
      const tries = seat.way.of(message.text)
      if (tries.some((one) => one.lost !== part)) throw new Failed(`the relay did not lose the ${part}`)
      return [{ place: message.place.called, sender: seat.who, text: message.text, tries: tries.length }]
    })
  /** The person asks for another try, if the app leaves that to them. Gives what happened. */
  const retries = async (seat, message) => {
    let how
    await step(seat.app ? `${seat.who} presses Retry if ${seat.the} asks for it` : `The bench sends it again with ${seat.the}`, seat.seenBy, async () => {
      const before = seat.way.of(message.text).length
      how = await until(`${seat.the} asks for another try or needs none`, 40_000, async () => {
        const found = (await look(seat, message.place))?.filter(({ text }) => text === message.text)
        const waiting = found?.find((row) => row.waiting)
        if (found?.length && !waiting) return 'not needed'
        if (waiting?.says) {
          await seat.retry(waiting)
          return 'asked for'
        }
        return waiting && seat.way.of(message.text).length > before ? 'by itself' : undefined
      })
      return [{ place: message.place.called, sender: seat.who, text: message.text, anotherTry: how }]
    })
    return how
  }

  /** Reads the server's files and gives them, or fails with everything that is wrong there. */
  const readAll = () => {
    // Before the files: what was answered by now must be in them.
    const sends = Object.values(ways).flatMap((way) => way.sends.map((send) => ({ ...send })))
    const known = readGroups(server.data)
    if (known.join() !== groups.map(({ group }) => group).sort().join()) throw new Failed('the server has other Groups than those of this run')
    const all = places.map((place) => ({ place, rows: readRecord(server.data, place.group.group, place.group.channels[place.channel], places.filter(({ group }) => group === place.group).map(({ group, channel }) => group.channels[channel])) }))
    const problems = all.flatMap(({ place, rows }) => wrongInRecord(place, places, rows, sends).map((problem) => `${place.called}: ${problem}`))
    for (const { text } of sends) if (!everything().some((message) => message.text === text)) problems.push(`a device sent ${quote(text)}, which nobody wrote`)
    for (const { shown, text } of everything()) if (shown && all.some(({ rows }) => rows.some((row) => row.text === text && row.id !== shown))) problems.push(`${quote(text)} has another ID on the desktop`)
    if (problems.length) throw new Failed(`in the server's files: ${problems.join('; ')}`)
    return all
  }
  const inRecord = (when) =>
    step(`The server's files hold what they should, ${when}`, 'server record', () =>
      readAll().flatMap(({ place, rows }) => rows.map(({ seq, id, sender, text, device }) => ({ place: place.called, seq, id, sender, text, device: Object.keys(place.group.devices).find((name) => place.group.devices[name] === device) }))))
  /** The message is one from its first try to its row on the desktop, and every answer gave its number. */
  const same = (...messages) =>
    step('What was sent again is the message the server has, with one ID and one number', 'relay', () => {
      const all = readAll().flatMap(({ rows }) => rows)
      for (const { seat, text, shown } of messages) {
        if (!all.some((row) => row.text === text)) throw new Failed(`the server does not have ${quote(text)}`)
        if (seat.saysIds && !shown) throw new Failed(`the desktop was never seen with ${quote(text)} as delivered`)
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
      const message = { place, sender: 'Mina', device: place.group.devices['second device'], recorded: true, confirmed: true, text: `Message ${++count} from Mina to ${place.group.name}${place === side ? ` ${SIDE}` : ''}, run ${run}` }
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
  await lost(minas, unanswered, 'answer', 2, 1)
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
  await retries(jos, third)
  await lost(jos, third, 'request', 2)
  await inRecord('without the message Jo could not send')
  await opens(jos, main)
  await writes(jos, main)
  await shows(jos, main)
  await opens(jos, other)
  await shows(jos, other)
  await mends(jos, third)
  await retries(jos, third)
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
  const how = await retries(jos, fourth)
  await lost(jos, fourth, 'answer', 2, how === 'not needed' ? 1 : 2)
  await shows(jos, main)
  await mends(jos, fourth)
  await retries(jos, fourth)
  await shows(jos, main)
  await writes(jos, main)
  await shows(jos, main)
  await shows(minas, main)
  await inRecord('after both were sent again')
  await same(fourth)
  await opens(minas, other)
  await step('The desktop tries for as long as it does by itself', 'desktop screen', async () => {
    let rows = []
    for (const end = Date.now() + WAITS.givesUp; Date.now() < end; await sleep(300)) {
      rows = (await look(minas, other))?.filter(({ text }) => text === given.text) ?? []
      const waiting = rows.find((row) => row.waiting)
      if (rows.length && (!waiting || waiting.says)) break
    }
    return told(other, rows)
  })
  await lost(minas, given, 'answer', 1)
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

  /**
   * After its start the app must have the message again and see to it that it arrives, by itself or once the person asks
   * for it. When it is gone, that is noted, and the scenario goes on without it.
   */
  const recovers = (seat, message) =>
    step(`${seat.The} has the message again and it gets through, or it is gone`, seat.seenBy, async () => {
      const { place, text } = message
      const before = seat.way.of(text).length
      let there = Date.now()
      let asked = 0
      for (const end = Date.now() + WAITS.recovers; Date.now() < end; await sleep(300)) {
        const tries = seat.way.of(text)
        if (tries.some(({ seq }) => seq !== null)) message.recorded = true
        const found = (await look(seat, place))?.filter((row) => row.text === text)
        const waiting = found?.find((row) => row.waiting)
        if (found?.length && !waiting) {
          message.recorded = message.confirmed = true
          return told(place, found)
        }
        if (!found || found.length || tries.length > before) there = Date.now()
        if (waiting?.says && Date.now() - asked > 5000) {
          asked = Date.now()
          await seat.retry(waiting)
        }
        if (Date.now() - there < WAITS.gone) continue
        if (message.recorded || !seat.app) throw new Failed(`${quote(text)} is gone from ${seat.the}`)
        misses('kept', seat, message, `Not on the screen in any look for ${WAITS.gone / 1000} seconds after the start, and not sent`)
        message.missing = true
        return []
      }
      throw new Failed(`${quote(text)} did not get through after ${seat.the} had started again`)
    })
  for (const [seat, part, place] of [[minas, 'answer', other], [minas, 'request', main], [jos, 'answer', main], [jos, 'request', other]]) {
    await opens(seat, place)
    await loses(seat, part, place)
    const message = await writes(seat, place, { lost: part })
    await lost(seat, message, part, 1)
    await step(`${seat.The === 'The desktop' ? 'The desktop app' : seat.The} closes with that message, and starts again`, seat.seenBy, async () => {
      await seat.close()
      seat.way.mend()
      for (const message of everything()) message.rows = undefined
      await seat.start()
      await open(seat, place)
    })
    await recovers(seat, message)
    await inRecord(`after ${seat.the} started again`)
    await shows(seat, place)
    await writes(seat, place)
    await shows(seat, place)
  }

  // Once more everywhere, a moment later: nothing came twice, and nothing went to another place.
  await sleep(WAITS.settles)
  for (const place of places) {
    await opens(minas, place)
    await shows(minas, place)
    await shows(jos, place, { fresh: true })
    await step(`Mina's second device reads ${place.called}`, 'native client', () =>
      seen(`${place.called} on the second device`, 20_000, () => tablet.messages(at(place)), (rows) => wrongIn(place, places, () => false, rows)).then((rows) => rows.map(({ sender, text }) => ({ place: place.called, sender, text }))))
  }
  await picture('end')
  await step('The server stops', 'bench', () => server.stop())
  await inRecord('at the end')
  const arrived = readAll().flatMap(({ rows }) => rows.map(({ text }) => text))
  for (const one of unmet) if (one.issue === REQUIREMENTS.kept.issue) one.seen += arrived.includes(one.message) ? '. It came later, after another message' : '. Not on the server at the end either'
  return { written: everything().length, arrived: arrived.length }
}
