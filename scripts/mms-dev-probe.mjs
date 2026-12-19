import { loadLocalMmsClient } from './load-local-mms-client.mjs'

let protocol

/** The first thread of the connection's (bound) profile with a running orchestrator turn. */
async function findActiveThread(client) {
  const listed = await client.request('threads.list')
  const { threads } = listed

  // Keep below the protocol pending-request cap even for very large histories.
  for (let offset = 0; offset < threads.length; offset += 32) {
    const batch = threads.slice(offset, offset + 32)
    const activity = await Promise.all(
      batch.map(async (thread) => {
        if (typeof thread?.id !== 'string') throw new Error('MMS returned a thread without an ID')
        const result = await client.request('orchestrator.isTurnActive', {
          threadId: thread.id
        })
        if (typeof result?.active !== 'boolean') throw new Error('MMS returned an invalid turn status')
        return result.active || result.running ? thread.id : null
      })
    )
    const threadId = activity.find((id) => typeof id === 'string')
    if (threadId) return threadId
  }
  return undefined
}

/** Return whether replacing the daemon would interrupt a running turn in any active profile. */
export async function probeMmsActiveTurn(homeDir, { timeoutMs = 10_000 } = {}) {
  protocol ??= loadLocalMmsClient()
  const { LocalMmsClient, readOwnerRecord, PROFILES_V1_CAPABILITY } = await protocol
  const owner = readOwnerRecord(homeDir)
  if (!owner?.endpoint) throw new Error('MMS owner record is not ready')
  const client = new LocalMmsClient({
    homeDir,
    ownerToken: owner.token,
    endpoint: owner.endpoint,
    clientBuild: 'dev-restart-probe',
    requestedCapabilities: [PROFILES_V1_CAPABILITY]
  })

  const probe = async () => {
    const hello = await client.connect()
    if (!hello.capabilities.includes(PROFILES_V1_CAPABILITY)) {
      throw new Error('MMS did not advertise profile support')
    }
    const listed = await client.request('profiles.list')
    const active = listed.profiles.filter((profile) => profile.status === 'active')
    if (active.length === 0) throw new Error('MMS lists no active profile')
    for (const profile of active) {
      await client.request('profiles.bind', { profile: profile.id })
      const threadId = await findActiveThread(client)
      if (threadId) return { active: true, threadId }
    }
    return { active: false }
  }

  let timer
  try {
    return await Promise.race([
      probe(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MMS activity probe timed out after ${timeoutMs}ms`)), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
    await client.close()
  }
}
