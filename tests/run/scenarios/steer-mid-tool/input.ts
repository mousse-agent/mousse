import { expect } from 'vitest'
import type { Scenario } from '../types'

/**
 * The user steers while a command runs (SPEC §13.6; docs/design/steer-and-interruptions.md). No steer cancels a tool
 * call: the steer waits for the command's result, then goes in, read once, inside the same run, and no second run
 * starts. Where it goes in is the adapter's:
 * - ACP agents, Antigravity included, hold it until the prompt ends and send it as the next prompt, with no cancel;
 * - Claude Code holds it past the result until the model writes, then cuts in;
 * - the Codex and Cursor fixtures have the steer reach the adapter after the command's result.
 * Pi takes it at its next step, which `steer-mid-turn` covers. Send now and the 30-minute limit, which may cut a
 * running call, are covered by the steer-hold and adapter tests.
 */
export const scenario: Scenario = {
  name: 'steer-mid-tool',
  prompt: 'Run the tests',
  adapters: ['acp', 'antigravity', 'claude-subscription', 'codex', 'cursor'],
  assert({ run, runs, messages, llmMessages }) {
    expect(run).toMatchObject({ status: 'completed' })
    expect(runs).toHaveLength(1)
    const users = messages.filter((message) => message.role === 'user').map((message) => message.content)
    expect(users).toEqual(['Run the tests', 'Use pnpm'])
    const at = (id: string) => messages.findIndex((message) => message.id === id)
    // The command ran to its end and kept its result, and its row sits above the steer.
    const tools = messages.filter((message) => message.toolCall)
    expect(tools).toHaveLength(1)
    expect(tools[0]!.toolCall).toMatchObject({ status: 'complete' })
    expect(JSON.stringify(tools[0])).not.toMatch(/interrupted|No result reported/i)
    const steer = messages.find((message) => message.role === 'user' && message.content === 'Use pnpm')!
    expect(at(tools[0]!.id)).toBeLessThan(at(steer.id))
    // The reply that answers the steer comes after it.
    const answer = messages.find((message) => message.role === 'assistant' && !message.kind && message.content.includes('pnpm'))!
    expect(answer).toBeDefined()
    expect(at(steer.id)).toBeLessThan(at(answer.id))
    // The model's context has the steer once, between the prompt and the final reply.
    const steers = llmMessages.filter((message) => message.role === 'user' && JSON.stringify(message.content).includes('Use pnpm'))
    expect(steers).toHaveLength(1)
    expect(llmMessages.at(-1)?.role).toBe('assistant')
  }
}
