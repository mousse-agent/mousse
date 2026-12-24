/** `<home>`: `prepareDowngrade` on the home, killed (SIGKILL) with everything converted and nothing committed. */
import { prepareDowngrade } from '../../src/mms/run/prepareDowngrade'

const home = process.argv[2]!
void prepareDowngrade({
  homeDir: home,
  fault: (point) => {
    if (point !== 'transaction.beforeCommit') return
    process.stdout.write('converted\n')
    process.kill(process.pid, 'SIGKILL')
  }
})
