import type { MousseMainService } from '../../src/mms/MousseMainService'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { piAdapter, type Script } from './phase6Fixture'

/** Turns of `mms`'s profile run on a scripted pi adapter that answers with `script`. */
export function scriptTurns(mms: MousseMainService, script: Script): void {
  mms.orchestrator.setHarness(testHarness({ adapters: [piAdapter(script)], profileHome: mms.getProfileHomeDir() }))
}
