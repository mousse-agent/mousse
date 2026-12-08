import { narrowPermissionMode, type PermissionMode } from './permissionMode'
import { readProjectThreadDefaults, type ProjectThreadDefaults } from './projectThreadDefaults'
import type { Project } from './types'
import { parseQualifiedId } from './threadRef'

export interface ProjectCheckoutLink extends ProjectThreadDefaults {
  id: string
  name: string
  iconOff?: true
  /** A custom image inside the checkout. Paths outside it are local to the computer that picked them. */
  iconPath?: string
  repositories?: string[]
}

export function checkoutGroupId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value) ? value : undefined
}

export function checkoutIconPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[:\0]/.test(value)) return undefined
  const parts = value.split(/[\\/]/)
  return parts.every((part) => part && part !== '.' && part !== '..') ? parts.join('/') : undefined
}

export function checkoutLinkOf(project: Project): ProjectCheckoutLink {
  const iconPath = checkoutIconPath(project.iconPath)
  return {
    id: project.checkoutOf ?? parseQualifiedId(project.id)?.id ?? project.id,
    name: project.name,
    ...(project.iconOff ? { iconOff: true } : iconPath ? { iconPath } : {}),
    ...(project.repositories ? { repositories: project.repositories } : {}),
    ...project.threadDefaults
  }
}

export function checkoutLinkWithinPermission(
  link: ProjectCheckoutLink | undefined,
  limit: PermissionMode | undefined
): ProjectCheckoutLink | undefined {
  return link?.permissionMode && limit
    ? { ...link, permissionMode: narrowPermissionMode(link.permissionMode, limit) }
    : link
}

export function repositoryNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined
  const names = value.map((entry) => typeof entry === 'string' ? entry.trim() : '')
  if (names.some((name) => name.length > 200 || !/^[\w-]+\/[\w.-]+$/.test(name))) return undefined
  return [...new Set(names)]
}

/** Decode a link supplied by a paired computer before using it to register a folder. */
export function readCheckoutLink(value: unknown): ProjectCheckoutLink | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  const id = checkoutGroupId(entry.id)
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!id || !name || name.length > 512) return undefined
  const iconPath = checkoutIconPath(entry.iconPath)
  const repositories = repositoryNames(entry.repositories)
  return {
    id,
    name,
    ...(entry.iconOff === true ? { iconOff: true } : iconPath ? { iconPath } : {}),
    ...(repositories ? { repositories } : {}),
    ...readProjectThreadDefaults(entry)
  }
}
