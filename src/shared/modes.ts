export type ModeType = 'primary' | 'subagent' | 'all'

export interface ModeDescriptor {
  id: string
  name: string
  description: string
  mode: ModeType
  prompt: string
  permission?: Record<string, string | Record<string, string>>
  tools?: Record<string, boolean>
  model?: string
  color?: string
  hidden?: boolean
  scope: string
  source: string
  path: string
}


export const TOOL_PERMISSION_MAP: Record<string, string> = {
  read: 'read',
  grep: 'grep',
  find: 'glob',
  ls: 'list',
  write: 'edit',
  edit: 'edit',
  bash: 'bash',
  git_status: 'read',
  git_diff: 'read',
  question_ask: 'question',
  // Its old name, as a mode's tool map may still name it.
  ask_user: 'question',
}

export function toolToPermissionKey(toolName: string): string {
  return TOOL_PERMISSION_MAP[toolName] ?? toolName
}
