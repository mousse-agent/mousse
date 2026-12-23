import { afterAll, beforeEach } from 'vitest'
import { createIsolatedMousseHome } from './isolatedMousseHome'

// setupFiles run before test-module imports, so even top-level default service
// construction cannot accidentally open the developer's credential store.
const isolation = createIsolatedMousseHome(process.env)
// A terminal a test opens is a plain shell that keeps no history: what a test types never lands in the person's own.
if (process.platform !== 'win32') Object.assign(process.env, { SHELL: '/bin/sh', HISTFILE: '/dev/null' })
beforeEach(() => isolation.ensureDefault())
afterAll(() => isolation.cleanup())

// Vitest ends a worker with SIGTERM, which runs no exit handlers. Run them, as when Mousse exits: a kill of a process tree
// that a test did not wait for ends what it froze, instead of leaving it stopped for good.
process.once('SIGTERM', () => {
  process.emit('exit', 143)
  process.kill(process.pid, 'SIGTERM')
})
