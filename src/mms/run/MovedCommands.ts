import type { CommandEnd } from '../harness/commandOutput'
import type { RunStore } from './RunStore'
import { noteLabel } from './restartNote'

/** A command the agent waited for that went on in the background. */
export interface MovedCommand {
  /** Names it in the thread's rows and here: an agent may use a task id again. */
  callId: string
  taskId: string
  command: string
  /** The file its whole output goes to, if the agent writes one. */
  outputFile?: string
  end?: CommandEnd
  /** The provider tells the agent no more: it did (`toldTurn`), or it cannot. */
  owed?: true
  /** The turn that ran it. */
  turn?: string
  /** The turn in which the agent was told how it ended. */
  toldTurn?: string
}

/** How many commands with nothing left to tell a thread keeps, for an Undo of the turn they were told in. */
export const KEPT_COMMANDS = 50

/**
 * The commands moved to the background while the agent waited for them (`moved_commands`, SPEC §12.9). A row is made when
 * the command moves. The provider tells the agent how it ended; once it cannot (`owe`), and for every row a restart
 * finds, Mousse does, with the thread's next prompt.
 *
 * A row stays after the agent was told, with the turn it was told in: once that turn is undone or edited away the agent
 * does not know the end any more, and is owed it again (`toTell`). Such rows go with the thread, and a prompt keeps only
 * the thread's newest `KEPT_COMMANDS` of them.
 */
export class MovedCommands {
  constructor(private readonly store: RunStore) {}

  record(threadId: string, command: MovedCommand): void {
    this.store.db
      .statement('INSERT OR REPLACE INTO moved_commands(thread_id, call_id, task_id, command, output_file, owed, turn_id) VALUES(?, ?, ?, ?, ?, 0, ?)')
      .run(threadId, command.callId, command.taskId, command.command, command.outputFile ?? null, command.turn ?? null)
  }

  /** How the command ended; the first word stands. */
  ended(threadId: string, callId: string, end: CommandEnd): void {
    this.store.db
      .statement('UPDATE moved_commands SET ended = ? WHERE thread_id = ? AND call_id = ? AND ended IS NULL')
      .run('killed' in end ? 'killed' : String(end.exitCode), threadId, callId)
  }

  /** A Stop could not end the provider's process: a command it took for stopped may still run. */
  stopFailed(threadId: string): void {
    this.store.db.statement("UPDATE moved_commands SET ended = NULL WHERE thread_id = ? AND ended = 'killed' AND told_turn IS NULL").run(threadId)
  }

  /** The provider will not tell the agent any more: the next prompt does. */
  owe(threadId: string, callId: string): void {
    this.store.db.statement('UPDATE moved_commands SET owed = 1 WHERE thread_id = ? AND call_id = ?').run(threadId, callId)
  }

  /** The agent answered in `turn` with the command's end in front of it. */
  told(threadId: string, callId: string, turn: string): void {
    this.store.db.statement('UPDATE moved_commands SET owed = 1, told_turn = ? WHERE thread_id = ? AND call_id = ?').run(turn, threadId, callId)
  }

  /** What was told in `turn`, before the turn's own id was known, was told in `known`. */
  toldIn(threadId: string, turn: string, known: string): void {
    this.store.db.statement('UPDATE moved_commands SET told_turn = ? WHERE thread_id = ? AND told_turn = ?').run(known, threadId, turn)
  }

  get(threadId: string, callId: string): MovedCommand | undefined {
    const row = this.store.db.statement('SELECT * FROM moved_commands WHERE thread_id = ? AND call_id = ?').get(threadId, callId)
    return row ? commandOf(row) : undefined
  }

  /**
   * What the thread's next prompt has to tell the agent, oldest first. `inConversation`: whether the conversation still
   * has a turn. A command of a turn it has not is unknown to the agent, so nothing is told of it; an end told in such a
   * turn is owed again. Read each time and not written down at an Undo, so that a Redo or a switch back needs nothing.
   */
  toTell(threadId: string, inConversation: (turn: string) => boolean): MovedCommand[] {
    const rows = this.store.db.statement('SELECT * FROM moved_commands WHERE thread_id = ? AND owed = 1 ORDER BY rowid').all(threadId).map(commandOf)
    const owed = rows.filter((row) => (!row.turn || inConversation(row.turn)) && !(row.toldTurn && inConversation(row.toldTurn)))
    for (const { callId } of rows.filter((row) => !owed.includes(row)).slice(0, -KEPT_COMMANDS))
      this.store.db.statement('DELETE FROM moved_commands WHERE thread_id = ? AND call_id = ?').run(threadId, callId)
    return owed
  }

  /** Boot: the provider's processes are gone, so every command left is Mousse's to tell. Joins the caller's transaction. */
  oweAll(): void {
    this.store.db.statement('UPDATE moved_commands SET owed = 1 WHERE owed = 0').run()
  }

  /** Whether the background task the provider calls `taskId` is one of these, with an end nobody told the agent yet. */
  hasTask(threadId: string, taskId: string): boolean {
    return this.store.db.statement('SELECT 1 FROM moved_commands WHERE thread_id = ? AND task_id = ? AND told_turn IS NULL').get(threadId, taskId) !== undefined
  }

  forgetThread(threadId: string): void {
    this.store.db.statement('DELETE FROM moved_commands WHERE thread_id = ?').run(threadId)
  }
}

function commandOf(row: Record<string, unknown>): MovedCommand {
  const ended = row.ended === null ? undefined : String(row.ended)
  return {
    callId: String(row.call_id),
    taskId: String(row.task_id),
    command: String(row.command),
    ...(row.output_file === null ? {} : { outputFile: String(row.output_file) }),
    ...(row.owed ? { owed: true as const } : {}),
    ...(row.turn_id === null ? {} : { turn: String(row.turn_id) }),
    ...(row.told_turn === null ? {} : { toldTurn: String(row.told_turn) }),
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
    return `- ${noteLabel(command) || 'command'}: ${how}.${outputFile ? ` Output: ${outputFile}` : ''}`
  }
  const files = commands.some((command) => command.outputFile)
  return [
    'How commands of yours that went on in the background ended. This is what really happened, also where something else says a command did not finish. '
      + (files ? 'Read the output file before you rely on a result, and do not' : 'Do not')
      + ' run a command again only to learn how it ended.',
    ...commands.map(line)
  ].join('\n')
}
