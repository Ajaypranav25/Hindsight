/** The guided tour's state (ARCHITECTURE §11.3), on the real bug hunt and the real engine. */
import { describe, expect, test, vi } from 'vitest'
import { compareRecordings, compile, record, recordAsync } from '../../core/index'
import { EXAMPLES } from '../examples'
import { memoryStorage } from '../lib/storage'
import { STORAGE_KEYS } from './defaults'
import { ManualScheduler } from './scheduler'
import { createStudioStore } from './store'
import { TOUR_EXAMPLE, TOUR_VALUE, TOUR_VARIABLE, tourMoment } from './tour'
import type { StudioStore } from './types'

const MINE = 'print("mine")\n'
const HUNT = EXAMPLES.find((example) => example.id === TOUR_EXAMPLE)!

function setup() {
  const storage = memoryStorage({ [STORAGE_KEYS.source]: MINE })
  const store = createStudioStore(
    {
      engine: { compile, recordAsync, compare: compareRecordings },
      storage,
      scheduler: new ManualScheduler(),
      examples: EXAMPLES,
    },
    { sharedSource: null },
  )
  return { store, storage }
}

const settled = (get: () => StudioStore) =>
  vi.waitFor(() => {
    expect(get().status.kind).toBe('ready')
    expect(get().recordedSource).toBe(get().source)
  })

async function started() {
  const { store, storage } = setup()
  store.getState().startTour()
  await settled(store.getState)
  return { store, storage, get: store.getState }
}

/** The tour's variable at the pen. */
function followed(state: StudioStore) {
  const frames = state.recording!.stateAt(state.time).frames
  return frames.flatMap((frame) => frame.locals).find((local) => local.name === TOUR_VARIABLE)
}

describe('the guided tour', () => {
  test('opens the bug hunt at its failure and keeps the user’s program', async () => {
    const { get } = await started()
    expect(get()).toMatchObject({
      source: HUNT.source,
      previousSource: MINE,
      tour: { step: 'rewind', done: false },
      time: get().recording!.length,
    })
  })

  test('each step is done by doing it, and goes on with the pen in place', async () => {
    const { get, storage } = await started()

    // Rewind.
    get().stepNav('over', 'backward')
    expect(get().tour).toEqual({ step: 'rewind', done: true })
    get().jumpToEnd()
    expect(get().tour?.done).toBe(true)

    // Where did this come from?
    get().nextTourStep()
    expect(get().tour).toEqual({ step: 'origin', done: false })
    expect(followed(get())?.value).toEqual({ kind: 'number', value: 411 })
    get().jumpToOrigin(followed(get())!.target, TOUR_VARIABLE)
    expect(get().tour?.done).toBe(true)

    // What if?
    get().nextTourStep()
    expect(get().tour).toEqual({ step: 'what-if', done: false })
    expect(followed(get())?.value).toEqual({ kind: 'number', value: 0 })
    await get().forkWhatIf(followed(get())!.target, Number(TOUR_VALUE), TOUR_VARIABLE)
    expect(get().tour?.done).toBe(true)
    expect(get().recording?.outcome.kind).toBe('finished')

    // The end.
    get().nextTourStep()
    expect(get().tour).toBeNull()
    expect(storage.read(STORAGE_KEYS.hintDismissed)).toBe('true')
  })

  test('can be walked through without doing anything', async () => {
    const { get } = await started()
    get().nextTourStep()
    get().nextTourStep()
    expect(get().tour).toEqual({ step: 'what-if', done: false })
  })

  test('starting again on the bug hunt does not count the old pen as a rewind', async () => {
    // Arrange
    const { get } = await started()
    get().endTour()
    get().seek(3)

    // Act
    get().startTour()

    // Assert
    expect(get().tour?.done).toBe(false)
    await settled(get)
    expect(get()).toMatchObject({ tour: { done: false }, time: get().recording!.length })
  })

  test('ends with its program, and is then still offered', async () => {
    const { get } = await started()
    get().restorePreviousSource()
    expect(get()).toMatchObject({ source: MINE, tour: null, hintDismissed: false })
    get().startTour()
    get().setSource(`${HUNT.source}// edited\n`)
    expect(get().tour).toBeNull()
  })
})

test('the moments are the lines the tour’s words are about', () => {
  const compiled = compile(HUNT.source)
  if (!compiled.ok) throw new Error('does not compile')
  const recording = record(compiled.program)
  const line = (step: Parameters<typeof tourMoment>[1]) =>
    HUNT.source.split('\n')[recording.locationAt(tourMoment(recording, step))!.line - 1]!.trim()
  expect(line('origin')).toBe('total / len(xs)')
  expect(line('what-if')).toBe('for i in 1..len(xs) {')
  expect(tourMoment(recording, 'rewind')).toBe(recording.length)
})
