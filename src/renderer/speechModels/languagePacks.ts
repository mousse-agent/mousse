import { localModelFileDownloadBytes, type LocalModelManifest, type LocalModelState } from '../../shared/localModels'

/** One language of a model that comes as a download per language. */
export interface LanguagePack {
  id: string
  label: string
  language: string
  /** As its maker writes it: a dialect or a way of writing has its own. */
  code: string
  /** What downloading it takes: nothing when a language that is there came in the same file. */
  bytes: number
  state: LocalModelState
}

/** The languages of the model `of`. */
export function languagePacks(manifests: readonly LocalModelManifest[], of: string, stateOf: (id: string) => LocalModelState): LanguagePack[] {
  const members = manifests.filter(({ pack }) => pack?.of === of)
  const there = new Set(members.filter(({ id }) => stateOf(id).status === 'downloaded').flatMap(({ files }) => files.map(({ sha256 }) => sha256)))
  return members.map((manifest) => ({
    id: manifest.id,
    label: manifest.label,
    language: manifest.pack!.language,
    code: manifest.pack!.code,
    bytes: manifest.files.reduce((total, file) => total + (there.has(file.sha256) ? 0 : localModelFileDownloadBytes(file)), 0),
    state: stateOf(manifest.id)
  }))
}

const baseOf = (code: string): string => code.split(/[-_]/)[0]!

/** The language a click on the model is about: the one in use, else one that is there or on its way, the system's or English first. */
export function packFor(packs: readonly LanguagePack[], used: string | undefined, system = navigator.language): LanguagePack {
  const chosen = packs.find(({ id }) => id === used)
  if (chosen) return chosen
  const having = (status: LocalModelState['status']) => packs.filter(({ state }) => state.status === status)
  const from = [having('downloaded'), having('downloading')].find((some) => some.length > 0) ?? packs
  const speaking = (code: string) => from.find((pack) => baseOf(pack.code) === baseOf(code))
  return speaking(system) ?? speaking('en') ?? from[0]!
}

/** How many languages `packs` are, a dialect or a way of writing counted with its language. */
export const languageCount = (packs: readonly LanguagePack[]): number => new Set(packs.map(({ code }) => baseOf(code))).size
