/**
 * The guided tour (ARCHITECTURE §11.3): three things to try on the bug hunt, in the studio itself.
 * Each step waits for the user to do it, but never insists: Next and Close always work. The tour is
 * about one program, so it ends as soon as the editor holds another.
 */
import type { StoreApi } from 'zustand/vanilla'
import type { Recording } from '../../core/index'
import { LineIndex } from '../../core/index'
import type { StudioActions, StudioState, StudioStore } from './types'

/** The gallery program the tour is about. */
export const TOUR_EXAMPLE = 'bug-hunt'

/** Rewind, "where did this come from?", and what-if, in that order. */
export const TOUR_STEPS = ['rewind', 'origin', 'what-if'] as const
export type TourStep = (typeof TOUR_STEPS)[number]

export interface TourState {
  readonly step: TourStep
  /** The user has done what the step asks for. */
  readonly done: boolean
}

/** The variable the tour follows, and the value that saves the run: the score the loop skips. */
export const TOUR_VARIABLE = 'total'
export const TOUR_VALUE = '88'

/** Where the pen starts a step: the first time the run reaches the line with this text. */
const MOMENTS: Readonly<Record<TourStep, string | null>> = {
  rewind: null,
  origin: 'total / len(xs)',
  'what-if': 'for i in',
}

/** The pen's place at the start of `step`: the end of the run (the crash) for the first one. */
export function tourMoment(recording: Recording, step: TourStep): number {
  const text = MOMENTS[step]
  if (text === null) return recording.length
  const { source } = recording.program
  const at = source.indexOf(text)
  const line = at === -1 ? 0 : new LineIndex(source).lineOf(at)
  return recording.lineHits(line)[0] ?? recording.length
}

/** Whether the run on screen is the tour's program, recorded. */
export function tourReady(state: StudioState): boolean {
  return (
    state.recording !== null &&
    state.recordedSource === state.source &&
    state.status.kind !== 'recording'
  )
}

/** Whether `state` shows that the user did what `step` asks for. */
function tried(state: StudioState, step: TourStep): boolean {
  if (!tourReady(state)) return false
  switch (step) {
    case 'rewind':
      return state.time < state.recording!.length
    case 'origin':
      return state.originMark !== null
    case 'what-if':
      return state.whatIf !== null
  }
}

type Get = StoreApi<StudioStore>['getState']
type Set = StoreApi<StudioStore>['setState']

export function tourActions(
  get: Get,
  set: Set,
): Pick<StudioActions, 'startTour' | 'nextTourStep' | 'endTour'> {
  const endTour = () => {
    set({ tour: null })
    get().dismissHint()
  }
  return {
    startTour: () => {
      get().loadExample(TOUR_EXAMPLE)
      if (get().exampleId === TOUR_EXAMPLE) set({ tour: { step: TOUR_STEPS[0], done: false } })
    },
    nextTourStep: () => {
      const { tour } = get()
      if (tour === null) return
      const step = TOUR_STEPS[TOUR_STEPS.indexOf(tour.step) + 1]
      if (step === undefined) return endTour()
      get().leaveWhatIf()
      get().stopPlay()
      const { recording } = get()
      if (recording === null) return
      get().seek(tourMoment(recording, step))
      set({ tour: { step, done: false } })
    },
    endTour,
  }
}

/** Marks the step done once the user has done it, and ends the tour with its program. */
export function followTour(store: StoreApi<StudioStore>): (state: StudioStore) => void {
  return (state) => {
    const { tour } = state
    if (tour === null) return
    if (state.exampleId !== TOUR_EXAMPLE) store.setState({ tour: null })
    else if (!tour.done && tried(state, tour.step))
      store.setState({ tour: { ...tour, done: true } })
  }
}
