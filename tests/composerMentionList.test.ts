import { describe, expect, it, vi } from 'vitest'
import { ComposerSuggestionList } from '../src/renderer/components/ComposerSuggestionList'
import type { SkillDescriptor } from '../src/shared/integrations'

const noop = () => {}

describe('mention suggestion list', () => {
  // [source, scope, managed, the label its icon gives]
  const sources: Array<[SkillDescriptor['source'], SkillDescriptor['scope'], boolean | undefined, string]> = [
    ['mousse-profile', 'global', undefined, 'Personal'],
    ['generated-agent', 'project', undefined, 'Project'],
    ['claude-project', 'project', undefined, 'Claude Code · project'],
    ['codex-global', 'global', undefined, 'Codex · personal'],
    ['cursor-project', 'project', undefined, 'Cursor · project'],
    ['opencode-global', 'global', undefined, 'OpenCode · personal'],
    ['agents-project', 'project', undefined, 'Agents folder · project'],
    ['claude-project', 'project', true, 'Project']
  ]

  it('keeps focus in the text box when the list is pressed, so composition is not interrupted', () => {
    // The component is a plain function: call it and fire the handler of the element it returns.
    const tree = ComposerSuggestionList({ rows: [], selected: 0, ariaLabel: 'Suggestions', onHover: noop, onPick: noop }) as unknown as { props: { onMouseDown?: (event: { preventDefault(): void }) => void } }
    const preventDefault = vi.fn()
    tree.props.onMouseDown?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })
})
