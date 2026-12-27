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
  if (came.join() !== planned.join()) problems.push(`${came.length} listeners came back, or others than the ${planned.length} that should`)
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

/** The figures of a run in which nothing was wrong. */
export function figuresOf({ plan, messages, rejoins }) {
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

/** Where the plan's 95 of 100 was missed. Every Group counts, and the quiet one in each part of the run. */
export function tooSlow({ busy, quiet, others }) {
  return Object.entries({ 'the busy Group': busy, 'the quiet Group before': quiet.before, 'the quiet Group beside the busy one': quiet.during, 'the quiet Group after': quiet.after, 'the other Groups': others })
    .filter(([, { everyoneInTime }]) => !(everyoneInTime >= SHARE))
    .map(([name, { everyoneInTime, toLast }]) => `in ${name}, ${everyoneInTime} of 100 messages reached everyone within ${WITHIN_MS} ms (p95 ${toLast.p95} ms)`)
}

/** Whether the clients kept up their own schedule. Without that, the load was less than the run says. */
export function behind({ plan, messages }) {
  const late = Math.max(...messages.filter(({ group }) => group === BUSY).map(lag))
  return late > 1_000_000 ? [`a busy message began ${round(late / 1e6)} s after it was due, so the Group did not get ${plan.rate} a second throughout`] : []
}

/**
 * Section 7's targets, each `met`, `missed` or `not established`, with what this run saw. A smaller run than the plan's
 * establishes none.
 */
export function targetsOf({ plan, figures, problems }) {
  const full = plan.groups === GROUPS && plan.people === PEOPLE && Object.entries(SIZES.full).every(([name, value]) => plan[name] === value)
  const seen = (target, slow, text) => ({ target, result: !full ? 'not established' : slow.length ? 'missed' : 'met', seen: full ? text : `this run was smaller: ${text}` })
  const open = (target, why) => ({ target, result: 'not established', seen: why })
  const { busy, quiet, quietBesideBusy: beside } = figures
  return [
    seen('5,000 devices connected to one server, 100,000 messages in a channel', [], `${plan.groups * plan.people} devices in ${plan.groups} Groups, ${plan.history} earlier messages in one channel`),
    seen('20 messages a second for half an hour, with devices coming back', problems.behind, `${plan.rate} a second for ${plan.together} s, ${figures.reconnects.count} devices came back`),
    seen('95 of 100 messages reach everyone online within 300 ms', problems.slow, `${busy.everyoneInTime} of 100 in the busy Group, ${quiet.during.everyoneInTime} in the quiet one beside it`),
    open('A quiet Group on the same server does not notice', `the plan gives no number for this. p95 to everyone was ${quiet.before.toLast.p95} ms before, ${quiet.during.toLast.p95} beside the busy Group and ${quiet.after.toLast.p95} after. Sent together with a busy message it took ${beside.medianDifferenceMs} ms longer than between two (median). That does not rule out an influence`),
    open('4 cores and 8 GB', 'the server had 4 cores of a larger, shared computer and could use 8 GiB of addresses, which is not a computer with 8 GB'),
    open('With encrypted messages', 'Groups do not encrypt messages yet: these were signed and went over TLS'),
    open('With files going through', 'no files were sent'),
    open('A Group of 100 works as well as one of 5', 'every Group in this run had the same size'),
    open('A second server doubles the room', 'there was one server'),
    open("A Group opens from the device's own copy at once", 'these were native clients without an app or a copy'),
    open('Creating a Group takes under 2 seconds', 'the Groups were written into the files before the server started')
  ]
}
