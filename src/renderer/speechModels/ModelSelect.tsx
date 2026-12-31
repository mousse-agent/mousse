import { Select, type SelectOption } from '../components/ui/Select'
import type { Catalogue, ModelRow } from './speechCatalogue'

const BROWSE = 'browse'

/** More models than this and typing in the open menu filters it. */
export const FILTER_AFTER = 8

/** An online model of another computer names its provider: a model that runs there may have the same name. */
const withProvider = (name: string, through: string | undefined): string => (through ? `${name} · ${through}` : name)

/** Beside a paid model of the same name, only this tells the free one. */
const menuName = ({ name, model, through }: ModelRow): string => withProvider(model.modelId.endsWith(':free') ? `${name} (free)` : name, through)

interface ModelSelectProps {
  id: string
  catalogue: Catalogue
  /** What it says while no model is chosen. */
  placeholder?: string
  disabled?: boolean
  onOpenChange?(open: boolean): void
  onPick(row: ModelRow): void
  onBrowse(): void
}

/** The models that can be used now, by where they run, and the way to all others. */
export function ModelSelect({ id, catalogue, placeholder = 'Choose a model', disabled, onOpenChange, onPick, onBrowse }: ModelSelectProps) {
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
      placeholder={placeholder}
      disabled={disabled}
      align="end"
      filterAfter={FILTER_AFTER}
      options={options}
      onOpenChange={onOpenChange}
      onChange={(key) => {
        const row = menu.find((entry) => entry.key === key)
        if (row) onPick(row)
        else if (key === BROWSE) onBrowse()
      }}
      {...(current ? { title: `${current.name}, ${where}`, renderValue: () => <span className="sp-chosen"><span>{current.name}</span><span className="sp-place">{where}</span></span> } : {})}
    />
  )
}
