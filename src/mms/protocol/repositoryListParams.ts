import { REPOSITORY_LIST_MAX, type RepositoryListFilter, type RepositoryListPart, type RepositoryListRequest } from '../../shared/repositoryLists'
import { DomainRpcError } from './domainRegistry'
import { asOptionalBoolean, asOptionalString } from './validators'

const PARTS: readonly RepositoryListPart[] = ['yours', 'asked', 'open', 'recent', 'found']

function invalid(message: string): never {
  throw new DomainRpcError('invalid_params', message)
}

const isPart = (value: unknown): value is RepositoryListPart => PARTS.includes(value as RepositoryListPart)

/** The value as an object with only these keys. */
function fields(value: unknown, name: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${name} must be an object`)
  const unknown = Object.keys(value).find((key) => !keys.includes(key))
  if (unknown) invalid(`${name} has an unknown field: ${unknown}`)
  return value as Record<string, unknown>
}

function filterOf(value: unknown): RepositoryListFilter {
  const { text, state, mine, label } = fields(value, 'filter', ['text', 'state', 'mine', 'label'])
  if (state !== undefined && state !== 'open' && state !== 'closed' && state !== 'merged') invalid('state must be open, closed or merged')
  const words = asOptionalString(text, 1024)
  const named = asOptionalString(label, 256)
  return { ...(words ? { text: words } : {}), ...(state ? { state } : {}), ...(asOptionalBoolean(mine, 'mine') ? { mine: true } : {}), ...(named ? { label: named } : {}) }
}

/** What `repository.list` asks for, with only the fields it knows. */
export function repositoryListRequest(params: Record<string, unknown>): RepositoryListRequest {
  const { kind, filter, rows, more } = params
  if (kind !== 'pulls' && kind !== 'issues') invalid('kind must be pulls or issues')
  const request: RepositoryListRequest = { kind }
  if (filter !== undefined) request.filter = filterOf(filter)
  if (rows !== undefined) {
    for (const count of Object.values(fields(rows, 'rows', PARTS))) {
      if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > REPOSITORY_LIST_MAX) invalid(`rows must be 1 to ${REPOSITORY_LIST_MAX}`)
    }
    request.rows = rows as RepositoryListRequest['rows']
  }
  if (more !== undefined) {
    const { part, after } = fields(more, 'more', ['part', 'after'])
    if (!isPart(part) || (part === 'found') !== (filter !== undefined) || (part === 'asked' && kind === 'issues')) invalid('more must name a part of the list')
    request.more = { part, after: asOptionalString(after ?? undefined, 512) ?? null }
  }
  return request
}
