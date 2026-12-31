import type { PhoneSpeechKind } from '../../shared/speechRelay'
import { Select, type SelectOption } from '../components/ui/Select'
import { chooseModel, type Catalogue, type ModelRow } from './speechCatalogue'
import { SPEECH_KINDS } from './speechKinds'

const BROWSE = 'browse'

/** More models than this and typing in the open menu filters it. */
export const FILTER_AFTER = 8

/** An online model of another computer names its provider: a model that runs there may have the same name. */
const withProvider = (name: string, through: string | undefined): string => (through ? `${name} · ${through}` : name)

/** Beside a paid model of the same name, only this tells the free one. */
const menuName = ({ name, model, through }: ModelRow): string => withProvider(model.modelId.endsWith(':free') ? `${name} (free)` : name, through)

/** The models of `kind` that can be used now, by where they run, and the way to all others. */
export function ModelSelect({ kind, id, catalogue, onPicked, onOpenChange }: { kind: PhoneSpeechKind; id: string; catalogue: Catalogue; onPicked?: () => void; onOpenChange: (open: boolean) => void }) {
  const { places, menu, current } = catalogue
  const where = current && (current.through ? `${current.through}, ${current.placeName}` : current.placeName)
  const listed = places.flatMap((place) => {
    const rows = menu.filter((row) => place.rows.includes(row)).map((row) => ({ key: row.key, name: menuName(row), group: place.name }))
    // A choice that cannot be used now stays in the menu, under where it runs.
    return current?.place === place.id && !rows.some((row) => row.key === current.key) ? [...rows, { key: current.key, name: withProvider(current.name, current.through), group: place.name }] : rows
  })
  if (current && !listed.some((row) => row.key === current.key)) listed.push({ key: current.key, name: withProvider(current.name, current.through), group: current.placeName })
  const options: SelectOption[] = [
    ...listed.map(({ key, name, group }) => ({ value: key, label: name, group, textValue: `${name} ${group}` })),
    { value: BROWSE, label: 'Browse all models' }
  ]
  return (
    <Select
      id={id}
      className="sp-select"
      value={current?.key}
      placeholder="Choose a model"
      align="end"
      filterAfter={FILTER_AFTER}
      options={options}
      onOpenChange={onOpenChange}
      onChange={(key) => {
        const row = menu.find((entry) => entry.key === key)
        if (!row) return SPEECH_KINDS[kind].openWindow()
        chooseModel(kind, row)
        onPicked?.()
      }}
      {...(current ? { title: `${current.name}, ${where}`, renderValue: () => <span className="sp-chosen"><span>{current.name}</span><span className="sp-place">{where}</span></span> } : {})}
    />
  )
}
