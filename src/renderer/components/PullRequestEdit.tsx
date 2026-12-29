import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { MAX_DESCRIPTION, type PullRequestChange } from '../../shared/pullRequestChanges'
import type { PageActions } from './PullRequestPickers'
import { Section } from './PullRequestPanelParts'

/** The title and description while they are edited, with how they were when that began. */
export interface TextDraft {
  title: string
  body: string
  from: { title: string; body: string }
  /** What was clicked, which gets the focus. */
  focus: 'title' | 'body'
}

export interface TextEditing {
  draft: TextDraft
  setDraft: (draft: TextDraft | null) => void
  saving: boolean
  error: string | null
  /** The description was cut when it was read, so only the title can be edited. */
  titleOnly: boolean
  save: () => void
}

/** What the draft changes; null when that is nothing. */
export function textChange({ title, body, from }: TextDraft): PullRequestChange | null {
  const edited = {
    ...(title.trim() !== from.title ? { title: { from: from.title, to: title.trim() } } : {}),
    ...(body !== from.body ? { body: { from: from.body, to: body } } : {})
  }
  return Object.keys(edited).length > 0 ? { type: 'text', ...edited } : null
}

/** Holds the draft of one page and saves it. A refused save keeps the text. */
export function useTextEditing(page: { bodyTruncated?: boolean }, draft: TextDraft | null, setDraft: (draft: TextDraft | null) => void, actions: PageActions | null): TextEditing | null {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!draft || !actions) return null
  const save = async () => {
    if (saving || !draft.title.trim()) return
    const change = textChange(draft)
    if (!change) return setDraft(null)
    setSaving(true)
    setError(null)
    const refused = await actions.change(change)
    setSaving(false)
    if (refused) setError(refused)
    else setDraft(null)
  }
  return { draft, setDraft: (next) => { setError(null); setDraft(next) }, saving, error, titleOnly: page.bodyTruncated === true, save: () => void save() }
}

/** Ctrl or ⌘ and Enter saves; Escape leaves only while nothing was written. */
const editKeys = (editing: TextEditing) => (event: KeyboardEvent) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    editing.save()
  } else if (event.key === 'Escape' && !textChange(editing.draft)) {
    event.preventDefault()
    event.stopPropagation()
    editing.setDraft(null)
  }
}

export function TitleInput({ editing }: { editing: TextEditing }) {
  const { draft, setDraft, saving } = editing
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (draft.focus === 'title') input.current?.focus() }, [draft.focus])
  return (
    <input
      ref={input}
      type="text"
      className="pr-edit-title"
      aria-label="Title"
      maxLength={256}
      value={draft.title}
      disabled={saving}
      onChange={(event) => setDraft({ ...draft, title: event.target.value })}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); editing.save() }
        else editKeys(editing)(event)
      }}
    />
  )
}

export function DescriptionEditor({ editing }: { editing: TextEditing }) {
  const { draft, setDraft, saving, error, titleOnly, save } = editing
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (draft.focus === 'body') area.current?.focus() }, [draft.focus])
  return (
    <Section title="Description" fold="description">
      {titleOnly ? <p className="pr-panel-note">The description is too long to edit here.</p> : (
        <textarea
          ref={area}
          className="pr-edit-body"
          aria-label="Description"
          maxLength={MAX_DESCRIPTION}
          value={draft.body}
          disabled={saving}
          onChange={(event) => setDraft({ ...draft, body: event.target.value })}
          onKeyDown={editKeys(editing)}
        />
      )}
      {error && <p className="pr-panel-error" role="alert">{error}</p>}
      <div className="pr-edit-actions">
        <button type="button" className="pr-panel-action" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
        <button type="button" className="pr-panel-action pr-edit-save" disabled={saving || !draft.title.trim()} aria-busy={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </Section>
  )
}
