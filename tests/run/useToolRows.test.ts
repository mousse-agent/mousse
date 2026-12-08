/**
 * A `use_tool` call reads as the tool it runs, for rows and the computer use guard alike, through the one reader of its
 * arguments (`useToolArguments`), which parses `arguments` sent as a JSON string: a runtime announces a call with its raw
 * arguments, before any parsing (docs/plans/local-tool-catalogue.md, "Calls").
 */
import { describe, expect, it } from 'vitest'
import { classifyCuaCall, guardedInput, useToolArguments, useToolTargetOf } from '../../src/shared/cuaActivity'
import { CuaRowGuard } from '../../src/mms/run/transcript/promptRuntime'

const SECRET = 'hunter2-typed-into-notes'

describe('a use_tool call as its rows read it', () => {
  it('reads arguments given as an object, as a JSON string of one, or not at all', () => {
    expect(useToolArguments(undefined)).toEqual({ value: {} })
    expect(useToolArguments({ brief: 'x' })).toEqual({ value: { brief: 'x' } })
    expect(useToolArguments('{"brief": "x"}')).toEqual({ value: { brief: 'x' } })
    expect(useToolArguments('{brief')).toEqual({ invalid: 'json' })
    expect(useToolArguments('[1]')).toEqual({ invalid: 'type' })
    // A blank string is not leaving the arguments out.
    expect(useToolArguments('  ')).toEqual({ invalid: 'json' })
    expect(useToolArguments('')).toEqual({ invalid: 'json' })
    expect(useToolTargetOf({ tool: 'thread_list', arguments: '  ' })).toBeUndefined()
    expect(useToolTargetOf({ tool: 'wake', arguments: '{"brief": "Check CI", "inMinutes": "20"}' })).toBe('wake')
    expect(useToolTargetOf({ tool: 'wake', arguments: { brief: 'Check CI' } })).toBe('wake')
    expect(useToolTargetOf({ tool: 'wake' })).toBe('wake')
    expect(useToolTargetOf({ tool: 'wake', arguments: 'not json' })).toBeUndefined()
  })

  it('a computer use call through use_tool with string arguments keeps only what the guard allows', () => {
    const input = { tool: 'computer_use', arguments: JSON.stringify({ tool: 'type_text', arguments: { text: SECRET, x: 10 } }) }
    const call = classifyCuaCall('use_tool', { input })
    expect(call).toEqual({ kind: 'use_tool_cua', tool: 'computer_use' })
    const kept = guardedInput(call, input)
    expect(kept).toEqual({ tool: 'computer_use', arguments: { tool: 'type_text', arguments: { x: 10 } } })
    expect(JSON.stringify(kept)).not.toContain(SECRET)
    // The row the guard writes for it keeps nothing it typed.
    const row = new CuaRowGuard().apply({ phase: 'start', callId: 'c1', title: 'Tool computer_use', summary: 'computer_use', details: [], response: JSON.stringify(input) } as never, { toolName: 'use_tool', args: input })
    expect(JSON.stringify(row)).not.toContain(SECRET)
  })

  it('any other tool through use_tool keeps its row and says which tool it ran', () => {
    const row = new CuaRowGuard().apply({ phase: 'start', callId: 'c2', title: 'Tool wake', summary: 'wake', details: [] } as never, { toolName: 'use_tool', args: { tool: 'wake', arguments: '{"brief":"Check CI"}' } })
    expect(row.activity).toMatchObject({ useToolTarget: 'wake' })
  })
})
