// What a load run shows, from what its clients wrote down and from the server's own files. Nothing here runs anything.
//
// A message's time is counted from when it was due, not from when it was sent: a server that keeps a sender waiting
// would otherwise look fast exactly when it is slow. Times are in microseconds in the files and in milliseconds here.

/** What the plan asks of the live part (docs/plans/groups-where-teams-work.md, section 7): 95 of 100 within 300 ms. */
export const WITHIN_MS = 300
export const SHARE = 95
/** As in load-client/src/main.rs. */
const BUSY = 0
const QUIET = 1
const REJOIN_EVERY = 100
const SECOND = 1_000_000
const AWAY = 80_000
/** Of every four quiet messages beside the busy Group the second and third are this much later. */
const APART = 25_000
/** The clients cut their times down to whole microseconds, each on its own. */
const CUT = 2

const GROUPS = 50, PEOPLE = 100
/** `full` is the plan's own size. `smoke` only shows that the run and its checks work. */
export const SIZES = {
  full: { groups: GROUPS, people: PEOPLE, history: 100_000, alone: 120, together: 1800, rate: 20 },
  smoke: { groups: 5, people: 20, history: 1000, alone: 4, together: 12, rate: 20 }
}

/** How many messages a Group gets in the run. */
export const messagesOf = (plan, group) => (group === BUSY ? plan.together * plan.rate : group === QUIET ? plan.alone * 2 + plan.together : 1)
export const allMessages = (plan) => Array.from({ length: plan.groups }, (_, group) => messagesOf(plan, group)).reduce((a, b) => a + b, 0)

const words = (run, group, i) => `Group ${group} message ${i}, run ${run}. The draft is ready for review. Please send comments by Friday.`
/** The one who writes in the quiet Group's words where nobody should: the fault `stray`. */
export const strayWords = (run) => words(run, QUIET, 0)
/** Who lost the connection last before message `i` of the busy Group, or 0. */
const returning = (plan, i) => (i < REJOIN_EVERY ? 0 : ((Math.floor(i / REJOIN_EVERY) - 1) % plan.people) + 1)

/** Says the first few of `problems`, and how many there are. */
const some = (problems) => (problems.length > 5 ? [...problems.slice(0, 5), `and ${problems.length - 5} more`] : problems)

/** What is wrong with what the listeners wrote down. Order, sender and words they check themselves as each copy arrives. */
export function wrongCopies({ plan, messages, listeners, rejoins }) {
  const problems = []
  const got = new Map(listeners.map((one) => [`${one.group}/${one.member}`, one.got]))
  if (listeners.length !== plan.groups * plan.people || got.size !== listeners.length) problems.push(`${listeners.length} listeners reported, of ${plan.groups * plan.people}`)
  for (let group = 0; group < plan.groups; group++) {
    const count = messagesOf(plan, group)
    for (let member = 1; member <= plan.people; member++) if (got.get(`${group}/${member}`) !== count) problems.push(`member ${member} of Group ${group} has ${got.get(`${group}/${member}`) ?? 0} of ${count} messages`)
    const sent = messages.filter((one) => one.group === group)
    if (sent.length !== count || sent.some(({ i }, at) => i !== at)) problems.push(`${sent.length} messages of Group ${group} are written down, of ${count}`)
    if (sent.some(({ arrived }) => arrived.length !== plan.people)) problems.push(`a message of Group ${group} has no time for every member`)
  }
  if (new Set(messages.map(({ id }) => id)).size !== messages.length) problems.push('two messages have one ID')
  const planned = Array.from({ length: Math.floor((messagesOf(plan, BUSY) - 1) / REJOIN_EVERY) }, (_, n) => `${(n % plan.people) + 1} after ${(n + 1) * REJOIN_EVERY}`)
  const came = rejoins.map(({ member, after }) => `${member} after ${after}`)
  if (came.join() !== planned.join()) problems.push(`${came.length} reconnects are written down, or others than the ${planned.length} that should be`)
  for (const { group, member, rejoined } of listeners) {
    const times = group === BUSY ? rejoins.filter((one) => one.member === member).length : 0
    if (rejoined !== times) problems.push(`member ${member} of Group ${group} says it reconnected ${rejoined} times, and ${times} are written down`)
  }
  return some(problems)
}

/** When each part should begin and did, and in the same microseconds as the messages. */
export function partsOf({ plan, messages, phases }) {
  const start = messages.find(({ group, i }) => group === QUIET && i === 0)?.due
  const planned = { before: 0, together: plan.alone, after: plan.alone + plan.together, others: plan.alone * 2 + plan.together }
  return Object.entries(planned).map(([name, seconds], at) => ({ name, planned: start + seconds * SECOND, began: phases[at]?.name === name ? phases[at].began : NaN }))
}

/**
 * What is wrong with where the parts were said to begin. The readings of the computer and a fault go by that, so none
 * may begin before its time. The last two begin late when the messages ahead of them do.
 */
export const wrongParts = (run) =>
  partsOf(run).filter(({ planned, began }) => !(began + CUT >= planned)).map(({ name, planned, began }) => `the part "${name}" ${Number.isNaN(began) ? 'has no beginning' : `began ${round((planned - began) / 1000)} ms early`}`)

/** When every message was due by the plan, counted from the first quiet one. The other Groups' have no fixed time. */
function dueBy(plan, { group, i }) {
  if (group === BUSY) return plan.alone * SECOND + (i * SECOND) / plan.rate
  const beside = i - plan.alone
  return i * SECOND + (beside >= 0 && beside < plan.together && [1, 2].includes(beside % 4) ? APART : 0)
}

/**
 * What is wrong with the times themselves: a schedule that is not the plan's, or an order in which things cannot have
 * happened. Such a run measured something else, however good its figures are. A slow server is not wrong in this sense:
 * it makes messages begin and arrive late, and never changes when they were due.
 */
export function wrongTimes({ plan, messages, rejoins }) {
  const problems = []
  const of = Array.from({ length: plan.groups }, (_, group) => messages.filter((one) => one.group === group))
  const start = of[QUIET][0]?.due
  for (const [group, sent] of of.entries())
    for (const [at, row] of sent.entries()) {
      const name = `message ${row.i} of Group ${group}`
      const before = sent[at - 1]
      if (![row.due, row.sent, row.acknowledged, ...row.arrived].every((us) => Number.isSafeInteger(us) && us >= 0)) problems.push(`${name} has a time that is none`)
      if (group <= QUIET && !(Math.abs(row.due - start - dueBy(plan, row)) <= CUT)) problems.push(`${name} was due ${round((row.due - start) / 1000)} ms after the first quiet one, not ${round(dueBy(plan, row) / 1000)}`)
      if (row.sent < row.due) problems.push(`${name} was sent before it was due`)
      if (row.acknowledged < row.sent) problems.push(`${name} was confirmed before it was sent`)
      if (row.arrived.some((us) => row.due + us + CUT < row.sent)) problems.push(`${name} arrived before it was sent`)
      if (before && row.sent < before.acknowledged) problems.push(`${name} was sent before the one ahead of it was confirmed`)
      if (before && row.arrived.some((us, member) => row.due + us + CUT < before.due + before.arrived[member])) problems.push(`${name} arrived before the one ahead of it`)
    }
  // One after the other, once both the busy and the quiet Group are done.
  let end = Math.max(...[BUSY, QUIET].map((group) => of[group].at(-1)?.acknowledged ?? 0))
  for (const [row] of of.slice(QUIET + 1)) {
    if (!row) continue
    if (row.due < end) problems.push(`the message of Group ${row.group} was due before the ones ahead of it were done`)
    end = row.acknowledged
  }
  for (const { member, after, left, back } of rejoins) {
    const name = `the reconnect of member ${member} after ${after} messages`
    const [last, next] = [of[BUSY][after - 1], of[BUSY][after]]
    if (!(back - left + CUT >= AWAY)) problems.push(`${name} took ${round((back - left) / 1000)} ms, less than the 80 it was away`)
    if (!(Math.abs(left - (last?.due + last?.arrived[member - 1])) <= CUT)) problems.push(`${name} did not begin when it had the last of them`)
    if (!(next?.due + next?.arrived[member - 1] + CUT >= back)) problems.push(`${name} ended after it had got the next one`)
  }
  return some(problems)
}

/** What is wrong with one Group in the server's files: `rows` as record.mjs reads them, against what was written there. */
export function wrongRows({ plan, run, group, rows, messages }) {
  const history = group === BUSY ? plan.history : 0
  const sent = messages.filter((one) => one.group === group)
  const problems = []
  if (rows.length !== history + sent.length) problems.push(`Group ${group} has ${rows.length} messages, not ${history + sent.length}`)
  const [writer] = rows
  for (const [at, row] of rows.entries()) {
    const i = at - history
    const text = i < 0 ? `Earlier message ${at}, run ${run}` : words(run, group, i)
    if (row.seq !== at + 1 || row.text !== text) problems.push(`Group ${group} has ${JSON.stringify(row.text)} as number ${row.seq}`)
    else if (i >= 0 && row.id !== sent[i]?.id) problems.push(`message ${i} of Group ${group} is there under another ID than it was sent with`)
    if (row.sender !== 'Sender' || row.device !== writer.device) problems.push(`message ${row.seq} of Group ${group} is from ${row.sender}, not from its writer`)
  }
  return some(problems)
}

const round = (n) => Math.round(n * 100) / 100
/** The value that `p` of 100 do not exceed (nearest rank). */
export const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil((p * values.length) / 100) - 1)]
/** Microseconds in, milliseconds out. */
const spread = (values) => ({ p50: round(percentile(values, 50) / 1000), p95: round(percentile(values, 95) / 1000), p99: round(percentile(values, 99) / 1000), max: round(percentile(values, 100) / 1000) })

const last = ({ arrived }) => arrived.reduce((a, b) => Math.max(a, b), 0)
const lag = ({ due, sent }) => sent - due

function figures(rows) {
  const latest = rows.map(last)
  const inTime = latest.filter((us) => us <= WITHIN_MS * 1000).length
  return {
    messages: rows.length,
    /** From when it was due until the last member had it. */
    toLast: spread(latest),
    /** The same from when its sending began, as the earlier measurements of Spaces counted. */
    toLastFromSend: spread(rows.map((row) => last(row) - lag(row))),
    acknowledged: spread(rows.map(({ sent, acknowledged }) => acknowledged - sent)),
    startedLate: spread(rows.map(lag)),
    /** Of 100 messages, those that every member had in time. Never rounded up: one late message is not "all". */
    everyoneInTime: Math.floor((10_000 * inTime) / rows.length) / 100,
    late: rows.length - inTime,
    lateCopies: rows.reduce((sum, { arrived }) => sum + arrived.filter((us) => us > WITHIN_MS * 1000).length, 0)
  }
}

/** The figures of a run. `invalid` has what makes them worth nothing, and is empty when they count. */
export function figuresOf(run) {
  const { plan, messages, rejoins } = run
  const of = (group) => messages.filter((one) => one.group === group)
  const busy = of(BUSY)
  const quiet = of(QUIET)
  const beside = quiet.slice(plan.alone, plan.alone + plan.together)
  // Of every four, the first and last are due together with a busy one and the others 25 ms later.
  const apart = (n) => [1, 2].includes(n % 4)
  const starts = busy.map(({ sent }) => sent)
  let next = 0
  const nearest = beside.map(({ sent }) => {
    while (next < starts.length && starts[next] < sent) next++
    return Math.min(...[starts[next - 1], starts[next]].filter((at) => at !== undefined).map((at) => Math.abs(sent - at)))
  })
  const time = (row) => last(row) - lag(row)
  const fours = Array.from({ length: Math.floor(beside.length / 4) }, (_, n) => {
    const [a, b, c, d] = beside.slice(n * 4, n * 4 + 4).map(time)
    return (a + d - b - c) / 2
  })
  const without = busy.map((row, i) => ({ ...row, arrived: row.arrived.filter((_, member) => member + 1 !== returning(plan, i)) }))
  return {
    invalid: [...wrongCopies(run), ...wrongTimes(run)],
    busy: figures(busy),
    quiet: { before: figures(quiet.slice(0, plan.alone)), during: figures(beside), after: figures(quiet.slice(plan.alone + plan.together)) },
    others: figures(messages.filter(({ group }) => group > QUIET)),
    /** Whether a quiet message is slower when it is sent together with a busy one than when it is sent between two. */
    quietBesideBusy: {
      together: { ...figures(beside.filter((_, n) => !apart(n))), nearestBusySendMs: round(percentile(nearest.filter((_, n) => !apart(n)), 50) / 1000) },
      between: { ...figures(beside.filter((_, n) => apart(n))), nearestBusySendMs: round(percentile(nearest.filter((_, n) => apart(n)), 50) / 1000) },
      foursCompared: fours.length,
      foursSlowerTogether: fours.filter((us) => us > 0).length,
      medianDifferenceMs: round(percentile(fours, 50) / 1000)
    },
    reconnects: {
      count: rejoins.length,
      /** Each of them more than once in a long run. */
      devices: new Set(rejoins.map(({ member }) => member)).size,
      /** From losing the connection until it is there again, with the 80 ms before the client tries. */
      away: spread(rejoins.map(({ left, back }) => back - left)),
      sentMeanwhile: rejoins.reduce((sum, { left, back }) => sum + busy.filter(({ sent }) => sent > left && sent < back).length, 0),
      /** The first messages after a member left: how long until everyone had them, and how often that member was last. */
      after: [1, 2, 3, 4].map((nth) => {
        const at = rejoins.map(({ after }) => after + nth - 1).filter((i) => i < busy.length)
        return { nth, messages: at.length, toLast: spread(at.map((i) => last(busy[i]))), returningWasLast: at.filter((i) => busy[i].arrived[returning(plan, i) - 1] === last(busy[i])).length }
      }),
      /** The busy Group without the member that came back most recently. Only to tell where the slowest come from. */
      withoutReturning: figures(without)
    }
  }
}

/**
 * Where the plan's 95 of 100 was missed. Each of these is judged alone: the busy Group, and the quiet one in each part of
 * the run. The other Groups send one message each and are judged as one, all their messages together: one late message
 * among 48 is not a miss, as one among any other 48 is not.
 */
export function tooSlow({ busy, quiet, others }) {
  return Object.entries({ 'the busy Group': busy, 'the quiet Group before': quiet.before, 'the quiet Group beside the busy one': quiet.during, 'the quiet Group after': quiet.after, 'the other Groups': others })
    .filter(([, { everyoneInTime }]) => !(everyoneInTime >= SHARE))
    .map(([name, { everyoneInTime, toLast }]) => `in ${name}, ${everyoneInTime} of 100 messages reached everyone within ${WITHIN_MS} ms (p95 ${toLast.p95} ms)`)
}

/**
 * Whether the clients kept up their own schedule, so that messages were sent as they were due. Without that, the load
 * was less than the run says.
 */
export function behind({ plan, messages }) {
  const late = (group) => messages.reduce((most, one) => (one.group === group ? Math.max(most, lag(one)) : most), 0)
  return [[BUSY, 'busy', plan.rate], [QUIET, 'quiet', 1]].filter(([group]) => late(group) > SECOND)
    .map(([group, name, rate]) => `a ${name} message began ${round(late(group) / SECOND)} s after it was due, so the Group did not get ${rate} a second throughout`)
}

/**
 * Section 7's targets, each `met`, `missed` or `not established`, with what this run saw. A smaller run than the plan's
 * establishes none, and neither does one whose measurements are wrong. In-time messages count only under the full load.
 */
export function targetsOf({ plan, figures, problems }) {
  const full = plan.groups === GROUPS && plan.people === PEOPLE && Object.entries(SIZES.full).every(([name, value]) => plan[name] === value)
  const seen = (target, slow, text, unless = []) => {
    if (figures.invalid.length) return open(target, `the measurements are wrong: ${figures.invalid[0]}`)
    if (!full) return open(target, `this run was smaller: ${text}`)
    if (!slow.length && unless.length) return open(target, `${unless[0]}. ${text}`)
    return { target, result: slow.length ? 'missed' : 'met', seen: text }
  }
  const open = (target, why) => ({ target, result: 'not established', seen: why })
  const { busy, quiet, quietBesideBusy: beside } = figures
  return [
    seen('5,000 devices connected to one server, 100,000 messages in a channel', [], `${plan.groups * plan.people} devices in ${plan.groups} Groups, ${plan.history} earlier messages in one channel`),
    seen('20 messages a second for half an hour, with devices coming back', problems.behind, `${plan.rate} a second for ${plan.together} s, ${figures.reconnects.devices} devices came back ${figures.reconnects.count} times`),
    seen('95 of 100 messages reach everyone online within 300 ms', problems.slow, `${busy.everyoneInTime} of 100 in the busy Group, ${quiet.during.everyoneInTime} in the quiet one beside it`, problems.behind),
    open('A quiet Group on the same server does not notice', `the plan gives no number for this. p95 to everyone was ${quiet.before.toLast.p95} ms before, ${quiet.during.toLast.p95} beside the busy Group and ${quiet.after.toLast.p95} after. Sent together with a busy message it took ${beside.medianDifferenceMs} ms longer than between two (median). That does not rule out an influence`),
    open('4 cores and 8 GB', 'the server had some cores of a larger, shared computer and could use 8 GiB of addresses, which is not a computer with 4 cores and 8 GB'),
    open('With encrypted messages', 'Groups do not encrypt messages yet: these were signed and went over TLS'),
    open('With files going through', 'no files were sent'),
    open('A Group of 100 works as well as one of 5', 'every Group in this run had the same size'),
    open('A second server doubles the room', 'there was one server'),
    open("A Group opens from the device's own copy at once", 'these were native clients without an app or a copy'),
    open('Creating a Group takes under 2 seconds', 'the Groups were written into the files before the server started')
  ]
}
