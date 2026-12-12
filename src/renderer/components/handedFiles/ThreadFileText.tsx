import Editor, { type BeforeMount, type Monaco } from '@monaco-editor/react'
import { useEffect, useRef, useState } from 'react'
import { useDiffThemeType } from '../../lib/diffTheme'
import { useMonacoCodeFont } from '../../lib/monacoCodeFont'
import { languageForPath } from '../../utils/fileEditor'
import { applyEditorTheme, MOUSSE_EDITOR_THEME, prepareFileEditor } from '../../utils/monacoTheme'
import { MarkdownDocumentEditor } from '../editors/MarkdownDocumentEditor'

/**
 * The text of a file of another computer's thread, read-only, as the Files panel shows a file: Markdown rendered (with
 * its source a tab away), anything else as code with its language's colours. Loaded only when such a file opens.
 * The editor keeps no model by the file's path: the Files panel may have a file of that path open.
 */
export default function ThreadFileText({ path, name, text }: { path: string; name: string; text: string }) {
  const codeFont = useMonacoCodeFont()
  const scheme = useDiffThemeType()
  const editor = useRef<Monaco | null>(null)
  useEffect(() => {
    if (editor.current) applyEditorTheme(editor.current)
  }, [scheme])
  const [languages, setLanguages] = useState<Set<string>>()
  if (languageForPath(path) === 'markdown') {
    return (
      <div className="handed-file-viewer-text">
        <MarkdownDocumentEditor value={text} readOnly defaultViewMode="preview" path={`inmemory://thread-file/${encodeURIComponent(path)}.md`} aria-label={name} />
      </div>
    )
  }
  const beforeMount: BeforeMount = (monaco) => {
    setLanguages(new Set(monaco.languages.getLanguages().map((language) => language.id)))
    editor.current = monaco
    prepareFileEditor(monaco)
  }
  return (
    <div className="handed-file-viewer-text files-monaco-editor">
      <Editor
        value={text}
        language={languageForPath(path, languages ?? ['plaintext'])}
        theme={MOUSSE_EDITOR_THEME}
        beforeMount={beforeMount}
        options={{
          readOnly: true, domReadOnly: true, automaticLayout: true, minimap: { enabled: false }, lineNumbers: 'on',
          scrollBeyondLastLine: false, fontFamily: codeFont, fontSize: 13, ariaLabel: name, renderValidationDecorations: 'off'
        }}
      />
    </div>
  )
}
