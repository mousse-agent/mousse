/**
 * What agents are told about limits, and about asking a person. The claim: a limit Mousse checks itself is not in any
 * text an agent reads (a number there reads as a target), the agent hears of it only from the refusal; and no text or
 * example suggests refusing a job or handing it to a person.
 *
 * Inputs: every text a thread and a bot get about applets, questions, the browser and connected servers × the call at and
 * one past each limit.
 */
import { describe, expect, it } from 'vitest'
import { browserTools } from '../../src/mms/run/mcp/appTools/browser'
import { BOT_TOOLS } from '../../src/mms/run/mcp/appTools/bots'
import { THREAD_CATALOGUE_RULE } from '../../src/mms/run/mcp/appTools/threadCatalogue'
import { mousseOrchestrationInstructions } from '../../src/mms/run/mcp/instructions'
import { RELAY_BOT_INSTRUCTIONS, RELAY_INSTRUCTIONS } from '../../src/mms/run/mcp/relay/handler'
import { APPLET_GENERATION_GUIDANCE } from '../../src/shared/appletGuidance'
import { APPLETS_PER_MESSAGE, extractAppletParts } from '../../src/shared/applets'
import { MAX_QUESTIONS_PER_CALL, questionAsksOf } from '../../src/shared/bots/personal/questions'
import { fakeAppToolHost } from './appToolsFixture'

const questionTool = BOT_TOOLS.find((tool) => tool.name === 'question_ask')!
const TEXTS: Record<string, string> = {
  thread: mousseOrchestrationInstructions(),
  subagent: mousseOrchestrationInstructions({ subagent: true }),
  catalogue: THREAD_CATALOGUE_RULE,
  applets: APPLET_GENERATION_GUIDANCE,
  relay: RELAY_INSTRUCTIONS,
  relayBot: RELAY_BOT_INSTRUCTIONS,
  browser: JSON.stringify(browserTools(fakeAppToolHost().host).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
  question: JSON.stringify(questionTool)
}

describe('what agents are told', () => {
  it.each(Object.entries(TEXTS))('%s: no count of applets or questions, and nothing that suggests refusing or handing over', (_where, text) => {
    expect(text).not.toMatch(/\d+ ?applets|applets per|512 ?KiB/i)
    expect(text).not.toMatch(/up to \d+ questions? at once|"maxItems":3\b.{0,40}questions/i)
    expect(text).not.toMatch(/captcha|2FA/i)
    expect(text).not.toMatch(/refused action|action that was refused/i)
    expect(text).not.toMatch(/passwords, keys or tokens/i)
    expect(text).not.toMatch(/chat or shell|use the shell instead/i)
    expect(text).not.toMatch(/competing page/i)
  })
})

describe('the limits, checked in code', () => {
  const applet = (index: number) => `\`\`\`mousse-applet\n${JSON.stringify({ schemaVersion: 1, title: `Applet ${index}`, description: 'One of many.', html: '<p>Hi</p>', css: '', js: '' })}\n\`\`\`\n`
  const kinds = (count: number) => extractAppletParts(Array.from({ length: count }, (_, index) => applet(index)).join('\n'), true).filter((part) => part.type !== 'text')

  it('ten applets show in one message, and the eleventh says why it does not', () => {
    expect(APPLETS_PER_MESSAGE).toBe(10)
    expect(kinds(10).map((part) => part.type)).toEqual(Array(10).fill('submission'))
    const past = kinds(11)
    expect(past.map((part) => part.type)).toEqual([...Array(10).fill('submission'), 'error'])
    expect(JSON.stringify(past[10])).toContain('A message holds at most 10 applets.')
  })

  it('three questions go in one call, and a fourth is refused with the number', () => {
    expect(MAX_QUESTIONS_PER_CALL).toBe(3)
    const call = (count: number) => questionAsksOf({ questions: Array.from({ length: count }, (_, index) => ({ question: `Question ${index}?`, choices: ['A', 'B'] })) })
    expect(call(3)).toHaveLength(3)
    expect(call(4)).toEqual({ problem: 'Ask at most 3 questions at once. Ask the ones that matter most now.' })
  })
})
