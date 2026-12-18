/**
 * Who and Do (Path step 2): a workflow as Do (its inputs and the `/slug --input`
 * text the scheduler runs), a bot's schedule, and the saved agent a run records.
 */
import { describe, expect, it } from 'vitest'
import { parseWorkflowCommand, workflowCommandText, workflowInputFields } from '../src/shared/workflows/workflowCommand'
import { tokenizeWorkflowCommand } from '../src/shared/workflows/commandTokenizer'

describe('Do: a workflow', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      tag: { type: 'string' as const, title: 'Tag' },
      count: { type: 'integer' as const },
      draft: { type: 'boolean' as const },
      channel: { $ref: '#/$defs/channel' }
    },
    required: ['tag'],
    $defs: { channel: { type: 'string' as const, enum: ['eng', 'all'] } }
  }

  it('writes /slug --input value that the daemon tokenizes back to the same values', () => {
    const fields = workflowInputFields(schema)
    const text = workflowCommandText('release-notes', { tag: 'v1.2 "beta"', count: '3', draft: 'true', channel: '' }, fields)
    expect(text).toBe('/release-notes --tag "v1.2 \\"beta\\"" --count 3 --draft')
    expect(tokenizeWorkflowCommand(text).map((token) => token.value)).toEqual(['/release-notes', '--tag', 'v1.2 "beta"', '--count', '3', '--draft'])
    expect(parseWorkflowCommand(text)).toEqual({ slug: 'release-notes', values: { tag: 'v1.2 "beta"', count: '3', draft: 'true' } })
    expect(parseWorkflowCommand('review open PRs')).toBeNull()
  })
})
