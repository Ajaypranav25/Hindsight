import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from 'react'
import { useStudio, useStudioActions } from '../state/context'
import {
  TOUR_STEPS,
  TOUR_VALUE,
  TOUR_VARIABLE,
  tourMoment,
  tourReady,
  type TourStep,
} from '../state/tour'
import { CloseIcon } from './icons'
import { useLayoutMode } from './useLayoutMode'
import './chrome.css'

interface StepText {
  readonly title: string
  /** What to do, and why. */
  readonly ask: ReactNode
  /** What just happened. */
  readonly done: ReactNode
}

const NAME = <code className="ch-tour-code">{TOUR_VARIABLE}</code>

const TEXT: Readonly<Record<TourStep, StepText>> = {
  rewind: {
    title: 'Rewind',
    ask: 'This run stopped because the average came out too low. Every step was recorded, so go back: press the outlined button, or drag the red pen to the left.',
    done: 'The code, the variables and the output are all back at that step. You can go anywhere in the run this way.',
  },
  origin: {
    title: 'Where did this come from?',
    ask: (
      <>
        The pen is now where the average is worked out. {NAME} is 411, and the scores add up to 499.
        Press ⟲ beside {NAME} to see what set it.
      </>
    ),
    done: (
      <>
        The pen jumped to the step that set {NAME}: the loop adding the last score, 84. It never
        added the first one, 88, because it counts from 1 and lists start at 0.
      </>
    ),
  },
  'what-if': {
    title: 'What if?',
    ask: (
      <>
        The loop is about to start and {NAME} is 0. Try the run with the missing score: press “what
        if” beside {NAME}, type {TOUR_VALUE} and press Enter.
      </>
    ),
    done: 'This time the average passes and the run gets to its end. The real run is kept beside it. To fix the code itself, make the loop start at 0.',
  },
}

/** The last step's outcome when the user tried another value and the check still failed. */
const STILL_FAILS =
  'The rest of the run was replayed with your value, and it still fails the check. The real run is kept beside it: go back to it to try another value.'

/** The controls a step is about; layout.css outlines them, and they are scrolled into view. */
const TARGETS: Readonly<Record<TourStep, string>> = {
  rewind: '[data-tour-target="rewind"]',
  origin: `[data-origin-of="${TOUR_VARIABLE}"]`,
  'what-if': `[data-what-if-of="${TOUR_VARIABLE}"]`,
}

/**
 * The guided tour's card: one step at a time, in the hint's place (pinned to the bottom of a
 * phone's screen). It covers nothing and blocks nothing: the studio is what the user tries.
 */
export function Tour() {
  const step = useStudio((s) => s.tour?.step ?? null)
  return step === null ? null : <TourCard step={step} />
}

function TourCard(props: { readonly step: TourStep }) {
  const { step } = props
  const done = useStudio((s) => s.tour?.done ?? false)
  const ready = useStudio(tourReady)
  // The step's controls are only on screen at its moment; a pen moved elsewhere can come back.
  const home = useStudio((s) =>
    step === 'rewind' || !tourReady(s) ? null : tourMoment(s.recording!, step),
  )
  const strayed = useStudio((s) => home !== null && s.time !== home) && !done
  const { nextTourStep, endTour, seek } = useStudioActions()
  const phone = useLayoutMode() === 'phone'
  const cardRef = useRef<HTMLElement>(null)
  const id = useId()
  const index = TOUR_STEPS.indexOf(step)
  const last = index === TOUR_STEPS.length - 1
  const text = TEXT[step]
  const fails = useStudio((s) => s.whatIf !== null && s.recording?.outcome.kind === 'error')

  useEffect(() => cardRef.current?.focus({ preventScroll: true }), [])

  useEffect(() => {
    const target = document.querySelector(TARGETS[step])
    if (typeof target?.scrollIntoView !== 'function') return
    target.scrollIntoView({ block: phone ? 'center' : 'nearest' })
  }, [step, phone])

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    endTour()
  }

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      className="ch-tour"
      aria-labelledby={`${id}-title`}
      onKeyDown={onKeyDown}
    >
      <div className="ch-tour-body" aria-live="polite">
        <h2 className="ch-tour-title" id={`${id}-title`}>
          <span className="ch-label">
            Tour {index + 1} of {TOUR_STEPS.length}
          </span>{' '}
          {text.title}
        </h2>
        <p className="ch-tour-text">{!done ? text.ask : fails ? STILL_FAILS : text.done}</p>
      </div>
      <div className="ch-tour-tools">
        {strayed && (
          <button
            type="button"
            className="ch-button ch-button-small"
            onClick={() => home !== null && seek(home)}
          >
            Put the pen back
          </button>
        )}
        <button
          type="button"
          className={`ch-button ch-button-small${done ? ' ch-run' : ''}`}
          disabled={!ready}
          onClick={nextTourStep}
        >
          {last ? 'Finish' : 'Next'}
        </button>
        <button
          type="button"
          className="ch-button ch-icon-button ch-hint-close"
          aria-label="Close the tour"
          onClick={endTour}
        >
          <CloseIcon />
        </button>
      </div>
    </section>
  )
}
