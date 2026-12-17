import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppFlavour } from '../../../shared/appFlavour'
import type { MousseImportAnswer, MousseImportAnswerResponse, MousseImportResult, MousseImportStatus } from '../../../shared/mousseImport'
import { applyMousseImport, type MousseImportTarget } from './apply'
import { readMousseImportPlan, type NormalMousseProfile } from './plan'

/** In the localstaging profile's folder: the answer, so the question is asked once. */
export const MOUSSE_IMPORT_RECORD = 'mousse-import.json'

interface ImportRecord {
  version: 1
  answer: MousseImportAnswer
  answeredAt: string
  /** `importing` until a `bring` finished (a crash midway still counts as answered). */
  state: 'importing' | 'done' | 'failed'
  /** Counts only: names of providers, skills and extensions, never a value of a setting or key. */
  result?: MousseImportResult
}

export class MousseImportRefused extends Error {
  constructor(readonly code: 'not_localstaging' | 'nothing_to_import', message: string) {
    super(message)
  }
}

export interface MousseImportServiceOptions {
  profileRoot: string
  flavour: () => AppFlavour
  /** The normal Mousse profile, found again on each call (`findNormalMousseProfile`). */
  findSource: () => NormalMousseProfile | undefined
  target: () => MousseImportTarget
  now?: () => Date
}

/**
 * Asks once, on Mousse localstaging only, whether to bring the owner's settings, providers and look from the normal
 * Mousse profile, and imports them when the answer is `bring`. The answer is recorded in the profile's folder before
 * anything is imported, so a window that crashes or a second window never asks again.
 */
export class MousseImportService {
  private running: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: MousseImportServiceOptions) {}

  private get recordPath(): string {
    return join(this.options.profileRoot, MOUSSE_IMPORT_RECORD)
  }

  private readRecord(): ImportRecord | undefined {
    try {
      const record = JSON.parse(readFileSync(this.recordPath, 'utf8')) as Partial<ImportRecord>
      return record && (record.answer === 'bring' || record.answer === 'empty') ? (record as ImportRecord) : undefined
    } catch (error) {
      // A record that is there but unreadable still counts as answered: never ask twice.
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? undefined : { version: 1, answer: 'empty', answeredAt: '', state: 'failed' }
    }
  }

  private writeRecord(record: ImportRecord): void {
    mkdirSync(this.options.profileRoot, { recursive: true })
    const temporary = `${this.recordPath}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.recordPath)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }

  status(): MousseImportStatus {
    if (this.options.flavour().id !== 'localstaging') return { state: 'none' }
    const record = this.readRecord()
    if (record) return { state: 'answered', answer: record.answer }
    return this.options.findSource() ? { state: 'ask' } : { state: 'none' }
  }

  /**
   * Records `answer` and, for `bring`, imports. An answer already recorded stands: a second window's answer changes
   * nothing, unless `again` (the CLI command, asked for by name) imports anew.
   */
  answer(answer: MousseImportAnswer, options: { again?: boolean } = {}): Promise<MousseImportAnswerResponse> {
    const run = this.running.then(() => this.answerNow(answer, options))
    this.running = run.catch(() => undefined)
    return run
  }

  private async answerNow(answer: MousseImportAnswer, options: { again?: boolean }): Promise<MousseImportAnswerResponse> {
    if (this.options.flavour().id !== 'localstaging')
      throw new MousseImportRefused('not_localstaging', 'Only Mousse localstaging brings settings from Mousse.')
    const recorded = this.readRecord()
    if (recorded && !(options.again && answer === 'bring')) return { status: { state: 'answered', answer: recorded.answer } }
    const source = answer === 'bring' ? this.options.findSource() : undefined
    if (answer === 'bring' && !source) throw new MousseImportRefused('nothing_to_import', 'No Mousse profile was found to bring settings from.')
    const answeredAt = (this.options.now?.() ?? new Date()).toISOString()
    this.writeRecord({ version: 1, answer, answeredAt, state: answer === 'bring' ? 'importing' : 'done' })
    if (answer === 'empty' || !source) return { status: { state: 'answered', answer } }
    try {
      const result = await applyMousseImport(readMousseImportPlan(source), this.options.target())
      this.writeRecord({ version: 1, answer, answeredAt, state: 'done', result })
      return { status: { state: 'answered', answer }, result }
    } catch (error) {
      this.writeRecord({ version: 1, answer, answeredAt, state: 'failed' })
      throw error
    }
  }
}
