import { describe, expect, it } from 'vitest'
import { mousseToolLabels, mousseToolSubject, webSearchSites } from '../../src/renderer/chat/components/agent-elements/tools/mousse-tools'

describe('a Mousse tool row in words', () => {
  // Its verb once had no forms, so the row threw and the chat stopped rendering.
  it.each(['question_withdraw', 'withdraw_question'])('labels %s', (tool) => {
    expect(mousseToolLabels(tool)).toEqual({
      running: 'Withdrawing a question',
      done: 'Withdrew a question',
      failed: "Couldn't withdraw a question",
    })
  })

  // A subagent is started and followed up through the thread tools: its row says subagent, not thread.
  it.each([
    ['thread_create', { kind: 'subagent', title: 'API reviewer', prompt: 'Review it' }, 'Starting a subagent in Mousse'],
    ['delegate_task', { title: 'API reviewer', prompt: 'Review it' }, 'Starting a subagent in Mousse'],
    ['create_subagent', { name: 'API reviewer', task: 'Review it' }, 'Starting a subagent in Mousse'],
    ['thread_send', { subagent: 'API reviewer', content: 'Fix it' }, 'Messaging a subagent in Mousse'],
    ['thread_wait', { delegationId: 'd1' }, 'Waiting for a subagent in Mousse'],
    ['thread_stop', { subagent: 'API reviewer' }, 'Stopping a subagent in Mousse'],
    ['thread_create', { kind: 'thread', projectId: 'p1', title: 'Fix login' }, 'Creating a thread in Mousse'],
    ['thread_create', { projectId: 'p1', title: 'Fix login' }, 'Creating a thread in Mousse'],
    ['thread_send', { threadId: 't1', content: 'Any news?' }, 'Messaging a thread in Mousse'],
    // Arguments not in yet, or cut to fit when saved.
    ['thread_create', undefined, 'Creating a thread in Mousse'],
    ['thread_create', { truncated: true, preview: '{"kind":"subagent"' }, 'Creating a thread in Mousse'],
  ])('%s %j reads "%s"', (tool, input, running) => {
    expect(mousseToolLabels(tool, input).running).toBe(running)
  })
})

describe('what a Mousse tool row names', () => {
  it.each([
    ['web_search', { query: 'robot vacuum prices', limit: 5 }, 'robot vacuum prices'],
    ['web_fetch', { url: 'https://example.com/a', format: 'markdown' }, 'https://example.com/a'],
    ['thread_create', { projectId: 'p1', title: 'Fix login', firstMessage: 'Please fix it' }, 'Fix login'],
    ['thread_create', { projectId: 'p1', firstMessage: 'Please fix the\nlogin page' }, 'Please fix the'],
    ['thread_send', { threadId: 't1', content: 'Any news?' }, 'Any news?'],
    ['skill_load', { name: 'work' }, 'work'],
    ['use_tool', { tool: 'thread_list', arguments: { query: 'design review' } }, 'thread_list: design review'],
    // Only ids: nothing readable to name (the row shows its arguments as any tool's).
    ['thread_read', { threadId: 't1' }, undefined],
    // Arguments cut to fit when saved.
    ['web_search', { truncated: true, preview: '{"query":"rob' }, undefined],
    ['web_search', undefined, undefined],
  ])('%s %j → %s', (tool, input, subject) => {
    expect(mousseToolSubject(tool, input)).toBe(subject)
  })

  it('cuts a long subject to one short line', () => {
    const subject = mousseToolSubject('web_search', { query: 'x'.repeat(500) })!
    expect(subject.length).toBeLessThanOrEqual(120)
    expect(subject.endsWith('…')).toBe(true)
  })
})

describe('the sites a web search found', () => {
  const hosts = (output: unknown) => webSearchSites(output).map((site) => `${site.title} @ ${site.host}`)

  it.each([
    ['a JSON result', JSON.stringify({ results: [{ title: 'A', url: 'https://www.a.test/x' }, { title: 'B', url: 'https://b.test/' }] }), ['A @ a.test', 'B @ b.test']],
    ['Title and URL lines', 'Title: A\nURL: https://a.test/x\n\nTitle: B\nURL: https://b.test/', ['A @ a.test', 'B @ b.test']],
    ['bare addresses, repeated', 'See https://a.test/x, and https://a.test/x.', ['a.test @ a.test']],
    ['an interrupted row’s wrapped text', { text: 'URL: https://a.test/' }, ['a.test @ a.test']],
    ['no address', 'No search results found.', []],
    ['an address that is not the web', 'URL: file:///etc/passwd\nURL: javascript:alert(1)', []],
    ['nothing', undefined, []],
  ])('%s', (_name, output, expected) => {
    expect(hosts(output)).toEqual(expected)
  })

  it('lists at most ten', () => {
    const output = Array.from({ length: 15 }, (_, i) => `URL: https://s${i}.test/`).join('\n')
    expect(webSearchSites(output)).toHaveLength(10)
  })
})
