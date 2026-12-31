import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { AuthContext } from '@earendil-works/pi-ai'
import { PI_AMBIENT_ENV, PI_AMBIENT_MARKER, PI_ENV_KEYS } from '../../pi/envKeys'

/** Whether what pi-ai found in the environment is cloud credentials, not a key. */
export const isCloudSignIn = (found: string | undefined): boolean => found === PI_AMBIENT_MARKER

/** `env` without the providers' API keys: what a profile that may not use them starts its processes from. */
export function withoutProviderKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = new Set(PI_ENV_KEYS)
  return Object.fromEntries(Object.entries(env).filter(([name]) => !keys.has(name.toUpperCase())))
}

/**
 * What pi-ai reads of the environment for a profile that may not use its keys. The cloud credentials of Bedrock and
 * Vertex are found only once the profile signed in with them (`has`): adding them is a person's own choice.
 */
export function signedInCloudOnly(has: (providerId: string) => boolean, processEnv: NodeJS.ProcessEnv = process.env): AuthContext {
  const keys = new Set(PI_ENV_KEYS)
  return {
    env: async (name) => {
      if (keys.has(name)) return undefined
      const cloud = Object.keys(PI_AMBIENT_ENV).find((providerId) => PI_AMBIENT_ENV[providerId]!.includes(name))
      return cloud && !has(cloud) ? undefined : processEnv[name]?.trim() ? processEnv[name] : undefined
    },
    // Vertex's credentials file, the only one a provider looks for.
    fileExists: async (path) => has('google-vertex') && access(path.replace(/^~/, homedir())).then(() => true, () => false)
  }
}
