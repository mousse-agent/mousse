import { useId, useState } from 'react'
import { COHERE_LANGUAGES, type DictationSelection } from '../../shared/dictation'
import type { PhoneSpeechSelection } from '../../shared/speechRelay'
import { SettingsRow } from '../components/settings/SettingsRow'
import { Select } from '../components/ui/Select'
import { sizeText } from '../speechModels/modelColumns'
import { FILTER_AFTER } from '../speechModels/ModelSelect'
import type { CurrentModel, LanguagePack, ModelRow } from '../speechModels/speechCatalogue'
import { dictationLanguageChoice, SPEECH_SPEEDS } from './speechPreferences'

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
export function LanguageRow({ selection, language, disabled, onChange }: { selection: DictationSelection | PhoneSpeechSelection | null; language: string; disabled?: boolean; onChange(language: string): void }) {
  const id = useId()
  const { codes, value } = dictationLanguageChoice(selection, language)
  const options = codes ? DICTATION_LANGUAGE_OPTIONS.filter((option) => codes.includes(option.value)) : DICTATION_LANGUAGE_OPTIONS
  return (
    <SettingsRow title="Language" anchor="speech-dictation-language" leading={<span />} htmlFor={id} control={<Select id={id} className="sp-voice" align="end" filterAfter={FILTER_AFTER} disabled={disabled} value={value} onChange={onChange} options={options} />} />
  )
}

/** The language of a speaking model that comes as one download per language; one that is not there yet is downloaded first. */
export function PackLanguageRow({ current, disabled, onSwitch }: { current: CurrentModel | null; disabled?: boolean; onSwitch(row: ModelRow, pack: LanguagePack): void }) {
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
      anchor="speech-language"
      leading={<span />}
      htmlFor={id}
      description={text}
      control={
        <Select
          id={id}
          className="sp-voice"
          align="end"
          disabled={disabled}
          value={modelId}
          options={packs.map((pack) => ({ value: pack.id, label: pack.language, ...(pack.state.status === 'downloaded' ? {} : { description: `Downloads ${sizeText(row.bytes ?? 0)}` }) }))}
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
