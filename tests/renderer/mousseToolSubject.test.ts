import { describe, expect, it } from 'vitest'
import { webSearchSites } from '../../src/renderer/chat/components/agent-elements/tools/mousse-tools'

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
})
