import { parseListedModelId } from './modelVariants'

/** A model ID and its independently selected reasoning effort. */
export interface ModelPick {
  model: string
  effort?: string
}

/** Encodes effort for a model menu or runtime that accepts one model string. */
export function modelIdWithEffort({ model, effort }: ModelPick): string {
  return effort ? `${model}:${effort}` : model
}

/** Reads a menu choice. A literal catalog ID, such as a local model tag, takes precedence. */
export function pickedSelection(id: string, models: readonly { id: string }[]): ModelPick {
  const { baseId: model, effort } = parseListedModelId(id, (candidate) => models.some((entry) => entry.id === candidate))
  return effort ? { model, effort } : { model }
}
