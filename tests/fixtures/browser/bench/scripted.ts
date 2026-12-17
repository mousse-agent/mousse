import { ScriptedAgent, type BenchTools } from './agent'
import { scoreTask, type BenchBackend, type StepRecord, type TaskRecord } from './score'
import type { BenchTask } from './tasks'

/** Reads the page's own state for the scorer. Only the runner holds it; the agent is never given it. */
export interface TruthReader {
  url: (page: string) => string
  reset: () => void
  truth: (page: string) => unknown
}

const settle = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Runs one task with the scripted driver: open the page, run each step (its retries come from tool replies only),
 * then score from the page's state. The state is read after a step only to score it; the agent never sees it.
 */
export async function runScriptedTask(task: BenchTask, tools: BenchTools, pages: TruthReader, backend: BenchBackend, options: { settleMs?: number } = {}): Promise<TaskRecord> {
  const settleMs = options.settleMs ?? 400
  const started = Date.now()
  pages.reset()
  const agent = new ScriptedAgent(tools)
  const stepResults: StepRecord[] = []
  let error: string | undefined
  try {
    const opened = await agent.open(pages.url(task.page))
    if (opened.isError) throw new Error(`browser_open failed: ${opened.text.slice(0, 300)}`)
    await settle(settleMs)
    for (const step of task.steps) {
      const result = await step.run(agent)
      let truthOk: boolean | undefined
      if (step.check) {
        await settle(settleMs)
        truthOk = step.check(pages.truth(task.page) as Record<string, unknown> | undefined)
      }
      let carryOn = !result.isError
      if (result.isError) {
        // An error reply: read the page once. A dialog waiting for an answer is the next step's to answer.
        await agent.observe()
        carryOn = agent.dialog !== undefined && agent.dialog !== null
      }
      stepResults.push({ label: step.label, ...(result.outcome ? { outcome: result.outcome } : {}), isError: result.isError, message: result.message.slice(0, 400), ...(truthOk === undefined ? {} : { truthOk }) })
      if (!carryOn) break
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  await settle(settleMs)
  const failed = stepResults.find((step) => step.isError)
  const done = !error && !failed && stepResults.length === task.steps.length
  return scoreTask({
    task,
    backend,
    driver: 'scripted',
    claim: { done, text: done ? 'every step replied without an error' : failed ? `${failed.label}: ${failed.outcome ?? 'error'} ${failed.message}`.trim() : error ?? 'stopped' },
    truth: pages.truth(task.page),
    calls: agent.calls,
    stepResults,
    wallMs: Date.now() - started,
    ...(error ? { error } : {})
  })
}
