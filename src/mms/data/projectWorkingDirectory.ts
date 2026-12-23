import { homedir } from 'os'
import { resolve } from 'path'

export function resolveProjectWorkingDirectory(projectPath?: string): string {
  return resolve(projectPath ?? homedir())
}
