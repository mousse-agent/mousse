import { useId, useState } from 'react'
import { COHERE_LANGUAGES } from '../../shared/dictation'
import { SettingsRow } from '../components/settings/SettingsRow'
import { Select } from '../components/ui/Select'
import { Download } from '../lib/icons'
import { sizeText } from '../speechModels/modelColumns'
import { FILTER_AFTER } from '../speechModels/ModelSelect'
import type { LanguagePack } from '../speechModels/languagePacks'
import type { CurrentModel, ModelRow } from '../speechModels/speechCatalogue'
import { SPEECH_SPEEDS } from './speechPreferences'

/** The rows of Settings, Speech that this computer's page and another computer's share. */

export const speedOptions = SPEECH_SPEEDS.map((speed) => ({ value: String(speed), label: `${speed}×` }))

/** Detection first, then each language by name. */
const DICTATION_LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto-detect' },
  ...[...COHERE_LANGUAGES].sort((a, b) => a.label.localeCompare(b.label)).map((entry) => ({ value: entry.code, label: entry.label }))
]

/** Why the chosen model cannot be used now: the only text a model's row has. */
export const reasonOf = (current: CurrentModel | null) => (current?.reason ? <span className="speech-settings-warn">{current.reason}</span> : undefined)

/** What uses a provider now, or undefined when nothing does. */
export function usesText(listening: boolean, speaking: boolean): string | undefined {
  if (listening && speaking) return 'Listening and Speaking use it now'
  return listening ? 'Listening uses it now' : speaking ? 'Speaking uses it now' : undefined
}

/** The language a listening model expects. */
export function LanguageRow({ language, disabled, onChange }: { language: string; disabled?: boolean; onChange(language: string): void }) {
  const id = useId()
  return (
    <SettingsRow title="Language" anchor="speech-dictation-language" leading={<span />} htmlFor={id} control={<Select id={id} className="sp-voice" align="end" filterAfter={FILTER_AFTER} disabled={disabled} value={language} onChange={onChange} options={DICTATION_LANGUAGE_OPTIONS} />} />
  )
}

/** A language and, while it is not there, what downloading it takes. */
const PackName = ({ pack: { language, state, bytes } }: { pack: LanguagePack }) => (
  <span className="sp-pack">
    <span>{language}</span>
    {state.status !== 'downloaded' && bytes > 0 && <span className="sp-get"><Download size={12} aria-label="Download" />{sizeText(bytes)}</span>}
  </span>
)

/** The language of a model that comes as a download per language; one that is not there yet is downloaded first. */
export function PackLanguageRow({ current, anchor, disabled, onSwitch }: { current: CurrentModel | null; anchor: string; disabled?: boolean; onSwitch(row: ModelRow, pack: LanguagePack): void }) {
  const id = useId()
  const [wanted, setWanted] = useState<string | null>(null)
  const row = current?.row
  const packs = row?.packs
  if (!row || !packs || row.model.source !== 'local') return null
  const { modelId } = row.model
  const next = packs.find((pack) => pack.id === wanted)
  const { state } = next ?? {}
  const text =
    state?.status === 'downloading'
      ? `Downloading ${next!.language}, ${Math.floor((state.receivedBytes / Math.max(1, state.totalBytes)) * 100)}%`
      : state?.status === 'error'
        ? <span className="speech-settings-error" role="alert">{`${next!.language}: ${state.message}`}</span>
        : undefined
  return (
    <SettingsRow
      title="Language"
      anchor={anchor}
      leading={<span />}
      htmlFor={id}
      description={text}
      control={
        <Select
          id={id}
          className="sp-voice"
          align="end"
          filterAfter={FILTER_AFTER}
          disabled={disabled}
          value={modelId}
          options={[...packs].sort((a, b) => a.language.localeCompare(b.language)).map((pack) => ({ value: pack.id, label: <PackName pack={pack} />, textValue: pack.language }))}
          renderValue={() => packs.find((pack) => pack.id === modelId)?.language}
          onChange={(packId) => {
            const pack = packs.find((entry) => entry.id === packId)
            if (!pack) return
            setWanted(packId)
            onSwitch(row, pack)
          }}
        />
      }
    />
  )
}
