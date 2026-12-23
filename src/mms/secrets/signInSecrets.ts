import { AgentBrowserError, type AgentSignInSecrets } from '../browser/AgentBrowser'
import type { SecretVault } from './SecretVault'

/**
 * A bot's saved sign-in passwords for its browser (`AgentSignInSecrets`): the access rules of every secret (the thread
 * it was given to may use it, by name) and one more, that it was saved for signing in at one site (`for: {signIn}`).
 * Refusals name the secret, never its value.
 */
export function vaultSignInSecrets(vault: () => SecretVault | undefined): AgentSignInSecrets {
  return {
    resolve: ({ name, threadId }) => {
      const store = vault()
      const refuse = (message: string): never => { throw new AgentBrowserError('refused', message) }
      const ask = 'Ask your owner for the site\'s password with secret_request, for: {"signIn": "<the sign-in page\'s origin>"}.'
      if (!store || !store.usableIn(name, threadId)) return refuse(`You have no secret named ${name}. ${ask}`)
      const binding = store.bindingFor(name)
      if (!binding?.signIn) return refuse(`${name} is not saved for signing in to a site, so it is not typed into pages. ${ask}`)
      const value = store.value(name)
      if (!value) return refuse(`The secret ${name} is gone. ${ask}`)
      return { value, origin: binding.origin, used: () => store.markUsed(name) }
    }
  }
}
