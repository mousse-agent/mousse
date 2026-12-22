import { SavedSessions } from '../../src/mms/harness/vendors/claude/savedSessions'
import { join } from 'node:path'

const files = (stateDir: string) => new SavedSessions<any>(join(stateDir, 'sessions'), () => true)

/** The session a Claude service kept for a thread, as a service started now would read it. */
export const savedClaudeSession = (stateDir: string, threadId: string): any => files(stateDir).get(threadId)

export const saveClaudeSession = (stateDir: string, threadId: string, session: object): void => files(stateDir).set(threadId, session)
