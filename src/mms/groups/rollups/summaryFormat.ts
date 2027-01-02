type Summary = { channel: string; messages: number; partial?: true; model: string; owner: string; /** When it was due. */ at: Date }

/** "30 Dec 2026, 09:00 GMT+5:30", on this computer's clock and the same in every language. */
function timeText(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset'
  }).formatToParts(at)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((one) => one.type === type)?.value ?? ''
  return `${part('day')} ${part('month')} ${part('year')}, ${part('hour')}:${part('minute')} ${part('timeZoneName')}`
}

/** A scheduled summary as it is posted. It goes out under its owner's name, so it says first what it is and who wrote it. */
export function scheduledSummary({ channel, messages, partial, model, owner, at }: Summary, body: string): string {
  const time = timeText(at)
  const covered = `${partial ? 'the newest ' : ''}${messages} ${messages === 1 ? 'message' : 'messages'}`
  const writer = [...model].slice(0, 200).join('')
  return `Scheduled summary of #${channel} for ${time}: ${covered}. Written by ${writer}, not by ${owner}.\n\n${body.trim()}\n\nEnd of the scheduled summary for ${time}.`
}

/** Several channels in one heading, short enough for the format below: "design, #sales and 3 more". */
export function channelsText(names: readonly string[]): string {
  const whole = names.join(', #')
  if ([...whole].length <= 160) return whole
  const first = [...(names[0] ?? '')].slice(0, 120).join('')
  return names.length > 1 ? `${first} and ${names.length - 1} more` : first
}

const FORMAT = new RegExp(
  '^Scheduled summary of #(.{1,200}) for (\\d{1,2} [A-Z][a-z]{2} \\d{4}, \\d\\d:\\d\\d GMT(?:[+-]\\d{1,2}(?::\\d\\d)?)?): ' +
    '(?:the newest )?\\d{1,3} messages?\\. Written by .{1,200}, not by .{1,200}\\.' +
    '\\n\\n\\S[\\s\\S]*\\n\\nEnd of the scheduled summary for \\2\\.$',
  'u'
)

/**
 * Whether a message has the whole format above: the heading, something under it, and an end for the same time. It only
 * keeps summaries from being summarized. It proves nothing about who or what wrote a message, and must never decide
 * what anyone may do: a person can copy the whole format. Keep matching this format when the one above changes.
 */
export const isScheduledSummary = (text: string) => FORMAT.test(text)

/** Whether it is a scheduled summary of exactly this channel, by the name in its heading. As above, this proves nothing. */
export function isSummaryOf(text: string, channel: string): boolean {
  const of = FORMAT.exec(text)?.[1]
  return of !== undefined && (of === channel || of === channelsText([channel]))
}
