import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { CopyIconButton } from '../chat/components/agent-elements/tools/copy-icon-button'
import { codeHighlighter } from '../chat/components/agent-elements/code-highlighter'
import { linePieces } from '../chat/components/agent-elements/code-colours'
import './backgroundWorkRow.css'

type CommandTokens = ReturnType<typeof codeHighlighter.highlight>

/** One line of a command: its text in the chat's code colours once they are known, plain until then. */
function commandLine(text: string, tokens: NonNullable<CommandTokens>['tokens'][number] | undefined): ReactNode {
  const pieces = tokens ? linePieces(tokens, text) : null
  if (!pieces) return text
  return pieces.map((piece, index) => (piece.colour ? <span key={index} className={piece.colour}>{piece.text}</span> : piece.text))
}

/**
 * A background command in full, as the terminal panel shows one: on its background, after a prompt, wrapped, in the
 * chat's code colours, with Copy (left off where the line already has its own).
 */
export function BackgroundCommandBlock({ command, copy = true }: { command: string; copy?: boolean }) {
  const [tokens, setTokens] = useState<CommandTokens>(null)
  useEffect(() => {
    let current = true
    setTokens(codeHighlighter.highlight({ code: command, language: 'shellscript' as never, themes: codeHighlighter.getThemes() }, (later) => {
      if (current) setTokens(later)
    }))
    return () => {
      current = false
    }
  }, [command])
  return (
    <span className="background-work-command">
      <span className="background-work-prompt" aria-hidden="true">$</span>
      <span className="background-work-command-text">
        {command.split('\n').map((text, index) => (
          <Fragment key={index}>
            {index > 0 && '\n'}
            {commandLine(text, tokens?.tokens[index])}
          </Fragment>
        ))}
      </span>
      {copy && <CopyIconButton text={command} label="Copy command" />}
    </span>
  )
}
