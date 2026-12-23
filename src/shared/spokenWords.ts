/**
 * What words said in voice chat may do to a question or an approval that is open: nothing. They never answer it, skip
 * it or close it, in a thread or a bot's chat; it is answered on screen. The words are saved at once and shown as
 * waiting, and the agent reads them after the card is gone.
 *
 * This is the one place that decides it. The thread's composer, the bot chat's Send and the service ask it.
 */
export function mayAnswerCard(message: { spoken?: true } | undefined): boolean {
  return !message?.spoken
}
