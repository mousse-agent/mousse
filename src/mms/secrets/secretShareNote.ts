import type { SecretShareView } from '../../shared/secform'

/** "2026-12-02 10:00 UTC": an end that still reads right when the note is read hours later. */
function at(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * What the agent (or bot) that may use secrets shared with `/secform` is told, quietly, with its next turn: their names,
 * when they end and how to use them. Never a value. Agent-facing wording, reviewed by a council (three reviewers,
 * December 2026); a change to it goes through that review again.
 */
export function secretShareNote(share: Pick<SecretShareView, 'names' | 'expiresAt' | 'singleUse'>): string {
  const [first] = share.names
  const many = share.names.length > 1
  const names = share.names.map((name) => `\`${name}\``).join(', ')
  return [
    many ? `The user shared ${share.names.length} secrets with you. Names: ${names}.` : `The user shared a secret with you. Name: ${names}.`,
    `Mousse keeps the ${many ? 'values' : 'value'} out of the chat; you have the ${many ? 'names' : 'name'} only.`,
    share.expiresAt ? `${many ? 'They expire' : 'It expires'} at ${at(share.expiresAt)}.` : `No expiry: the user removes ${many ? 'them' : 'it'} when done.`,
    `This note asks for nothing: use ${many ? 'them' : 'it'} only when a task the user asked for needs ${many ? 'them' : 'it'}.`,
    `Pass secrets [{ "name": "${first}" }] to secret_run: that one command gets the value as the environment variable ${first}, and its output comes back masked.${many ? ' One command can name several.' : ''}`,
    share.singleUse
      ? `Single use: Mousse deletes ${many ? 'each one' : 'it'} after the first secret_run command that names it, even if that command fails, so do not test ${many ? 'them' : 'it'} first${many ? ', and name every one a command needs in that command' : ''}.`
      : `In an MCP server's settings, \${secret:${first}} reads it.`,
    `If ${many ? 'one is' : 'it is'} gone, ask the user to share it again with /secform; never ask them to paste a value in the chat.`,
    'Never print or echo a value in a reply, a message or command output.'
  ].join(' ')
}
