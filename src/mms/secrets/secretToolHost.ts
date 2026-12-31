import { fetchWithSecret, prepareSecretFetch } from './secretFetch'
import type { SecretToolHost } from '../run/mcp/appTools/secrets'
import { threadGitEnv } from '../git/threadPushes'
import type { SecretRequests } from './SecretRequests'
import type { SecretVault } from './SecretVault'
import { runWithSecrets } from './runWithSecrets'

/**
 * What `secret_request` and `secret_run` reach (#595): the profile's open requests and its vault. A command gets the
 * named secrets only when the thread may use them, and its output is masked with every secret the thread may use.
 */
export function createSecretToolHost(input: { vault: SecretVault; requests: SecretRequests; scratchRoot: string; baseEnv?: NodeJS.ProcessEnv }): SecretToolHost {
  const { vault, requests } = input
  return {
    prepareFetch: request => prepareSecretFetch(vault, request),
    fetch: request => fetchWithSecret(vault, request),
    // Only a bot's chat can take a late answer: a request of its work ends when the wait does.
    request: (threadId, request, signal, options) => requests.request(threadId, request, {
      signal,
      ...(options?.runId ? { setByRun: options.runId } : {}),
      ...(options?.chat ? options.chat : options?.bot ? { detach: false } : {})
    }),
    endThread: (threadId) => requests.endThread(threadId),
    usableIn: (name, threadId) => vault.usableIn(name, threadId),
    masker: (threadId) => vault.maskerFor(threadId),
    list: () => vault.list().filter((entry) => !entry.singleUse).map((entry) => ({
      name: entry.name,
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
      ...(entry.binding ? { boundTo: entry.binding.host || 'a service' } : {})
    })),
    saved: (name) => vault.isSaved(name),
    reveal: (name, threadId) => vault.reveal(name, threadId),
    share: (name, threadId) => {
      if (vault.bindingFor(name)) throw new Error(`No saved secret is named ${name}.`)
      vault.grant(name, threadId)
    },
    run: async (run) => {
      const secrets = run.secrets.map((entry) => {
        if (!vault.usableIn(entry.name, run.threadId)) throw new Error(`This thread has no secret named ${entry.name}.`)
        const binding = vault.bindingFor(entry.name)
        if (binding) throw new Error(`${entry.name} is bound to ${binding.service ?? new URL(binding.origin).host}; use secret_fetch.`)
        const value = vault.value(entry.name)
        if (value === undefined) throw new Error(`The secret ${entry.name} is gone (it expired or was removed).`)
        return { ...entry, value }
      })
      // Built before the use is counted: a single-use secret is deleted then, and its output must still be masked.
      const mask = vault.maskerFor(run.threadId) ?? ((text: string) => text)
      for (const entry of secrets) vault.markUsed(entry.name)
      return runWithSecrets({
        command: run.command,
        cwd: run.cwd,
        secrets,
        mask,
        scratchRoot: input.scratchRoot,
        timeoutMs: run.timeoutMs,
        signal: run.signal,
        baseEnv: { ...(input.baseEnv ?? process.env), ...(run.contain ? {} : threadGitEnv(run.threadId)) },
        // A personal bot's command: its locked environment plus the named secrets, held or open as its sandbox policy says.
        ...(run.contain ? { contain: run.contain } : {})
      })
    }
  }
}
