import type { DriverRuntime } from '../../../src/mms/harness/driver'
import { LoginSession } from '../../../src/mms/providers/LoginSession'
import type { ProviderLoginEvent } from '../../../src/shared/providerAuth'

export function pasteCursorKey(runtime: DriverRuntime, cwd: string, key: string) {
  const session = new LoginSession('paste-cursor-key')
  session.on('event', (event: ProviderLoginEvent) => {
    if (event.type === 'prompt') session.respond({ sessionId: session.sessionId, kind: 'prompt', value: key })
  })
  return runtime.signIn!(session, cwd, 'api_key')
}
