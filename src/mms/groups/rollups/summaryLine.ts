type Summary = { channel: string; messages: number; partial?: true; model: string; owner: string }

/** How every scheduled summary starts. It goes out under its owner's name, so it says first what it is and who wrote it. */
export const summaryLine = ({ channel, messages, partial, model, owner }: Summary) =>
  `Scheduled summary of #${channel}: ${partial ? 'the newest ' : ''}${messages} ${messages === 1 ? 'message' : 'messages'}. Written by ${model}, not by ${owner}.`

/**
 * Whether a message is a scheduled summary, of whichever schedule, member or computer: nothing else about it says so.
 * Keep recognising this line when the one above changes, as older builds and older messages have it.
 */
export const isScheduledSummary = (text: string) =>
  /^Scheduled summary of #.+: (the newest )?\d+ messages?\. Written by .+, not by .+\.(\n|$)/.test(text)
