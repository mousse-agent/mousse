import { existsSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ThreadJournal } from '../../src/mms/data/ThreadJournal'
import { ThreadActionService, UNCAPTURED_START_FILE } from '../../src/mms/actions/ThreadActionService'
import { CodeRevertService } from '../../src/mms/actions/CodeRevertService'
import { PublishService } from '../../src/mms/actions/PublishService'
import { waitAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { pressed } from '../support/userRequest'

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const append = ThreadJournal.prototype.append
ThreadJournal.prototype.append = function (record) {
  if (config.phase === 'before-capture-journal' && record.operationType === 'action-checkpoint' && record.state === 'git_applied') process.exit(86)
  const receipt = (record.details as { receipt?: { kind: string } } | undefined)?.receipt
  const target = record.state === 'git_applied' && receipt?.kind === (config.kind === 'nested-checkpoint' ? 'checkpoint' : config.kind)
  if (target && config.phase === 'before') process.exit(86)
  const result = append.call(this, record)
  if (target && config.phase === 'after') process.exit(86)
  return result
} as typeof append
switch (config.kind) {
  case 'nested-checkpoint': {
    const heldThreadLease = await waitAcquireExecutionLease(config.thread, { source: 'crash-parent' })
    const service = new ThreadActionService(config.thread)
    service.beginTurn({ ...config.options, heldThreadLease }, config.baseSha)
    writeFileSync(join(config.repo, 'value.txt'), 'nested parent change\n')
    await service.checkpointExistingTurn({ ...config.options, turnId: 'nested-snapshot', heldThreadLease }, config.baseSha, 'completed')
    break
  }
  case 'checkpoint':
    await new ThreadActionService(config.thread).runCheckpointedAction(config.options, () => {
      if (config.startIndexLock) {
        if (!existsSync(join(config.thread, UNCAPTURED_START_FILE))) throw new Error('Start capture unexpectedly succeeded')
        rmdirSync(config.startIndexLock)
      }
      writeFileSync(join(config.repo, 'value.txt'), 'checkpoint result\n')
    })
    break
  case 'revert': await pressed('Revert', () => new CodeRevertService(config.thread).revertCode(config.actionId, config.repo)); break
  case 'publish': await pressed('Publish', () => new PublishService(config.thread).publish(config.source, config.repo, config.target, undefined, config.options)); break
}
throw new Error('Crash boundary was not reached')
