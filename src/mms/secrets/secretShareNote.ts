import { timeLeft, type SecretShareView } from '../../shared/secform'

/**
 * What the agent (or bot) that may use secrets shared with `/secform` is told, quietly, with its next turn: their names,
 * how long they last and how to use them. Never a value. The agent-facing wording; changes go through council review.
 */
export function secretShareNote(share: Pick<SecretShareView, 'names' | 'expiresAt' | 'singleUse'>, now: number): string {
  const [first] = share.names
  const many = share.names.length > 1
  const lasting = share.expiresAt ? `${many ? 'They expire' : 'It expires'} in ${timeLeft(Date.parse(share.expiresAt) - now)}` : `${many ? 'They stay' : 'It stays'} until the user revokes ${many ? 'them' : 'it'}`
  return [
    `The user shared ${many ? `${share.names.length} secrets` : 'a secret'} with you in a secure form: ${share.names.join(', ')}.`,
    `Mousse keeps the ${many ? 'values' : 'value'} out of the chat; you have the ${many ? 'names' : 'name'} only.`,
    `${lasting}${share.singleUse ? `, and ${many ? 'each' : 'it'} is deleted after its first use` : ''}.`,
    `Use ${many ? 'one' : 'it'} by name with secret_run: secrets [{ "name": "${first}" }] gives it to one command as the environment variable ${first} (or a file whose path is in ${first}_FILE), and its output comes back masked. \${secret:${first}} reads it in an MCP server's settings.`,
    `Use ${many ? 'them' : 'it'} for what the user asks. Never print, echo or write ${many ? 'a value' : 'the value'} into a reply, a message or a file.`
  ].join(' ')
}
