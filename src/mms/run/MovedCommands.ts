import type { CommandEnd } from '../harness/commandOutput'
import type { RunStore } from './RunStore'
import { noteLabel } from './restartNote'

/** A command the agent waited for that went on in the background, whose end the agent has not been told. */
export interface MovedCommand {
  taskId: string
  callId: string
  command: string
  /** The file its whole output goes to. */
  outputFile: string
  end?: CommandEnd
}

/**
 * The commands moved to the background while the agent waited for them (`moved_commands`, SPEC §12.9). A row is made when
 * the command moves and deleted only once the agent answered with the command's end in front of it. Meanwhile the
 * provider tells the agent; once it cannot (`owe`), and for every row a restart finds, Mousse does, with the thread's
 * next prompt.
 */
export class MovedCommands {
  constructor(private readonly store: RunStore) {}

  record(threadId: string, command: MovedCommand): void {
    this.store.db
      .statement('INSERT OR REPLACE INTO moved_commands(thread_id, task_id, call_id, command, output_file, owed) VALUES(?, ?, ?, ?, ?, 0)')
      .run(threadId, command.taskId, command.callId, command.command, command.outputFile)
  }

  /** How the command ended; the first word stands. */
  ended(threadId: string, taskId: string, end: CommandEnd): void {
    this.store.db
      .statement('UPDATE moved_commands SET ended = ? WHERE thread_id = ? AND task_id = ? AND ended IS NULL')
      .run('killed' in end ? 'killed' : String(end.exitCode), threadId, taskId)
  }

  /** The provider will not tell the agent any more: the next prompt does. */
  owe(threadId: string, taskId: string): void {
    this.store.db.statement('UPDATE moved_commands SET owed = 1 WHERE thread_id = ? AND task_id = ?').run(threadId, taskId)
  }

  told(threadId: string, taskIds: readonly string[]): void {
    for (const taskId of taskIds) this.store.db.statement('DELETE FROM moved_commands WHERE thread_id = ? AND task_id = ?').run(threadId, taskId)
  }

  get(threadId: string, taskId: string): MovedCommand | undefined {
    const row = this.store.db.statement('SELECT * FROM moved_commands WHERE thread_id = ? AND task_id = ?').get(threadId, taskId)
    return row ? commandOf(row) : undefined
  }

  /** What the thread's next prompt has to tell the agent, oldest first. */
  owed(threadId: string): MovedCommand[] {
    return this.store.db.statement('SELECT * FROM moved_commands WHERE thread_id = ? AND owed = 1 ORDER BY rowid').all(threadId).map(commandOf)
  }

  /** Boot: the provider's processes are gone, so every command left is Mousse's to tell. Joins the caller's transaction. */
  oweAll(): void {
    this.store.db.statement('UPDATE moved_commands SET owed = 1 WHERE owed = 0').run()
  }

  has(threadId: string, taskId: string): boolean {
    return this.get(threadId, taskId) !== undefined
  }

  forgetThread(threadId: string): void {
    this.store.db.statement('DELETE FROM moved_commands WHERE thread_id = ?').run(threadId)
  }
}

function commandOf(row: Record<string, unknown>): MovedCommand {
  const ended = row.ended === null ? undefined : String(row.ended)
  return {
    taskId: String(row.task_id),
    callId: String(row.call_id),
    command: String(row.command),
    outputFile: String(row.output_file),
    ...(ended === undefined ? {} : { end: ended === 'killed' ? { killed: true as const } : { exitCode: Number(ended) } })
  }
}

/** What the agent is told, with its next prompt, of the commands that ended without it knowing. */
export function formatMovedCommandNote(commands: readonly MovedCommand[]): string {
  const line = ({ command, end, outputFile }: MovedCommand): string => {
    const how = !end
      ? 'no end was recorded, so it may have been cut off or still run'
      : 'killed' in end
        ? 'was stopped before it finished'
        : `finished with exit code ${end.exitCode}`
    return `- ${noteLabel(command) || 'command'}: ${how}. Output: ${outputFile}`
  }
  return [
    'How commands of yours that went on in the background ended. This is what really happened, also where something else says a command did not finish. Read the output file before you rely on a result, and do not run a command again only to learn how it ended.',
    ...commands.map(line)
  ].join('\n')
}
