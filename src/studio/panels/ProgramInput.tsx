import { type ChangeEvent, type DragEvent, type FocusEvent, useId, useRef, useState } from 'react'
import { inputLines, MAX_TRACE_INPUT_LENGTH, readsInput } from '../../core/index'
import { formatCount } from '../lib/format'
import { useStudio, useStudioActions } from '../state/context'
import './panels.css'

/**
 * The text the program reads with `input()` and `input_lines()` (SPEC §10.2), typed here or taken
 * from a file. It shows for a program that reads input, and for one that was given some anyway; a
 * program that does not compile (yet) goes by its last recording, so the box stays while one types.
 */
export function ProgramInput() {
  const input = useStudio((s) => s.input)
  const wanted = useStudio((s) => {
    const program = s.compile?.ok ? s.compile.program : s.recording?.program
    return program !== undefined && readsInput(program)
  })
  // Emptying the box must not take it away from under the cursor.
  const [focused, setFocused] = useState(false)
  if (!wanted && input === '' && !focused) return null
  return <InputBox input={input} unread={!wanted} onFocusChange={setFocused} />
}

function InputBox(props: {
  readonly input: string
  /** The program never reads its input. */
  readonly unread: boolean
  readonly onFocusChange: (focused: boolean) => void
}) {
  const { input, unread, onFocusChange } = props
  const { setInput } = useStudioActions()
  const [open, setOpen] = useState(true)
  const [problem, setProblem] = useState('')
  const textRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const id = useId()

  const change = (text: string) => {
    setProblem('')
    setInput(text)
  }

  const readFile = async (file: File) => {
    const read = await inputFromFile(file)
    if (read.ok) change(read.text)
    else setProblem(read.error)
  }

  const fileChosen = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Cleared, so choosing the same file again still counts as a change.
    event.target.value = ''
    if (file) void readFile(file)
  }

  const dragOver = (event: DragEvent) => {
    if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault()
  }

  const drop = (event: DragEvent) => {
    const file = event.dataTransfer.files[0]
    if (!file) return
    event.preventDefault()
    void readFile(file)
  }

  const blur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) onFocusChange(false)
  }

  return (
    <section
      className="pn-input"
      aria-labelledby={`${id}-title`}
      onFocus={() => onFocusChange(true)}
      onBlur={blur}
      onDragOver={dragOver}
      onDrop={drop}
    >
      <div className="pn-input-head">
        <button
          type="button"
          id={`${id}-title`}
          className="pn-act pn-act--word"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen(!open)}
        >
          Input
        </button>
        <span className="pn-note">{inputSize(input)}</span>
        {open && (
          <div className="pn-input-tools">
            {input !== '' && (
              <button
                type="button"
                className="ch-button ch-button-small"
                onClick={() => {
                  change('')
                  textRef.current?.focus()
                }}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              className="ch-button ch-button-small"
              onClick={() => fileRef.current?.click()}
            >
              Use a file…
            </button>
          </div>
        )}
      </div>
      {open && (
        <div id={`${id}-body`}>
          <textarea
            ref={textRef}
            className="pn-input-text"
            aria-label="Text the program reads"
            aria-describedby={unread ? `${id}-unread` : undefined}
            placeholder="input() gives the next line, input_lines() all that are left"
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={MAX_TRACE_INPUT_LENGTH}
            value={input}
            onChange={(event) => change(event.target.value)}
          />
          {unread && (
            <p className="pn-hint" id={`${id}-unread`}>
              This program does not read its input: input() gives the next line
            </p>
          )}
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        hidden
        data-testid="program-input-file"
        onChange={fileChosen}
      />
      <p className="pn-input-problem" role="status">
        {problem}
      </p>
    </section>
  )
}

/** "3 lines", or "Empty". */
export function inputSize(input: string): string {
  const { length } = inputLines(input)
  return length === 0 ? 'Empty' : `${formatCount(length)} ${length === 1 ? 'line' : 'lines'}`
}

type FileInput =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }

const TOO_LONG = `is longer than ${formatCount(MAX_TRACE_INPUT_LENGTH)} characters, the most an input can have`

/** The text of a file to give a program, unless it is too long or not text at all. */
export async function inputFromFile(
  file: Pick<File, 'name' | 'size' | 'arrayBuffer'>,
): Promise<FileInput> {
  // UTF-8 takes at most three bytes for each UTF-16 unit: a file beyond that is not worth reading.
  if (file.size > 3 * MAX_TRACE_INPUT_LENGTH + 3)
    return { ok: false, error: `${file.name} ${TOO_LONG}` }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    return { ok: false, error: `${file.name} is not a text file in UTF-8` }
  }
  if (text.includes('\0')) return { ok: false, error: `${file.name} is not a text file` }
  if (text.length > MAX_TRACE_INPUT_LENGTH) return { ok: false, error: `${file.name} ${TOO_LONG}` }
  return { ok: true, text }
}
