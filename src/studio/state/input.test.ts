/** The program's input in the studio (SPEC §10.2, ARCHITECTURE §11.3): state, runs, links, files. */
import { describe, expect, test } from 'vitest'
import {
  compareRecordings,
  compile,
  encodeTraceFileSync,
  record,
  recordAsync,
  runInput,
  traceBundle,
} from '../../core/index'
import { describeRun, recreateRun } from '../analysis/run-description'
import { appLink, fragmentOfAppLink } from '../desktop/bridge'
import { MAX_SHARED_SOURCE_LENGTH, momentFromFragment, shareFragment } from '../lib/share'
import { memoryStorage } from '../lib/storage'
import { STORAGE_KEYS } from './defaults'
import type { Startup } from './initial-state'
import { ManualScheduler } from './scheduler'
import { isStale, momentTime } from './selectors'
import { createStudioStore } from './store'
import { fakeRecording, scriptedEngine } from './testing'
import type { Engine, Example, KeyValueStorage } from './types'

const EXAMPLES: readonly Example[] = [
  { id: 'plain', title: 'Plain', summary: '', source: 'print(1)\n', outcome: 'finished', pen: 0 },
  {
    id: 'reader',
    title: 'Reader',
    summary: '',
    source: 'print(input())\n',
    outcome: 'finished',
    pen: 0,
    input: 'from the example\n',
  },
]
const READER = 'for line in input_lines() { print(line) }\n'

function setup(storage: KeyValueStorage = memoryStorage(), startup?: Startup, real = false) {
  const engine = scriptedEngine()
  const realEngine: Engine = { compile, recordAsync, compare: compareRecordings }
  const scheduler = new ManualScheduler()
  const store = createStudioStore(
    { engine: real ? realEngine : engine, storage, scheduler, examples: EXAMPLES },
    startup ?? { sharedSource: null },
  )
  return { engine, scheduler, storage, store }
}

const stored = (source: string, input?: string) =>
  memoryStorage({
    [STORAGE_KEYS.source]: source,
    ...(input === undefined ? {} : { [STORAGE_KEYS.input]: input }),
  })

describe('the program’s input', () => {
  test('is given to the run, and changing it records the program again', async () => {
    // Arrange
    const { store, engine, scheduler } = setup(stored(READER, 'one\n'))
    const first = store.getState().run()
    await engine.resolveNext(fakeRecording({ length: 5 }))
    await first
    expect(engine.recorded[0]!.options.input).toBe('one\n')
    expect(isStale(store.getState())).toBe(false)

    // Act
    store.getState().setInput('one\ntwo\n')

    // Assert: stale (and so without a moment) until the auto-run lands.
    expect(isStale(store.getState())).toBe(true)
    expect(momentTime(store.getState())).toBeNull()
    scheduler.advance(600)
    expect(engine.recorded).toHaveLength(2)
    expect(engine.recorded[1]!.options.input).toBe('one\ntwo\n')
    await engine.resolveNext(fakeRecording({ length: 8 }))
    expect(store.getState().recordedInput).toBe('one\ntwo\n')
    expect(isStale(store.getState())).toBe(false)
  })

  test('waits for Run when auto-run is off', () => {
    const { store, engine, scheduler } = setup(stored(READER))
    store.getState().updateSettings({ autoRun: false })
    store.getState().setInput('x')
    scheduler.advance(5000)
    expect(engine.recorded).toHaveLength(0)
  })

  test('is saved with the program and restored with it', () => {
    const { store, storage, scheduler } = setup(stored(READER))
    store.getState().setInput('kept\n')
    scheduler.advance(400)
    expect(storage.read(STORAGE_KEYS.input)).toBe('kept\n')
    expect(setup(storage).store.getState()).toMatchObject({ source: READER, input: 'kept\n' })
  })

  test('comes with an example and goes with the program it belongs to', () => {
    // Arrange
    const { store, storage } = setup(stored(READER, 'mine\n'))

    // Act
    store.getState().loadExample('reader')

    // Assert
    expect(store.getState()).toMatchObject({
      input: 'from the example\n',
      previousSource: READER,
      previousInput: 'mine\n',
    })
    expect(storage.read(STORAGE_KEYS.previousInput)).toBe('mine\n')

    // Act, Assert: a program without input has none, and the kept one comes back with its own.
    store.getState().loadExample('plain')
    expect(store.getState().input).toBe('')
    store.getState().restorePreviousSource()
    expect(store.getState()).toMatchObject({ source: READER, input: 'mine\n', previousInput: '' })
  })

  test('is kept when a link brings the same program with another input', () => {
    const { store } = setup(stored(READER, 'mine\n'))
    store.getState().openSharedSource(READER, null, 'theirs\n')
    expect(store.getState()).toMatchObject({
      input: 'theirs\n',
      previousSource: READER,
      previousInput: 'mine\n',
    })
  })

  test('arrives with the link the page was opened with', () => {
    const storage = stored('print("mine")\n')
    const { store } = setup(storage, { sharedSource: READER, sharedInput: 'linked\n' })
    expect(store.getState().input).toBe('linked\n')
    expect(storage.read(STORAGE_KEYS.input)).toBe('linked\n')
  })

  test('opens with a trace file', async () => {
    // Arrange
    const compiled = compile(READER)
    if (!compiled.ok) throw new Error('does not compile')
    const recording = record(compiled.program, { input: 'a\nb\n' })
    const bundle = traceBundle({ recording, time: 4, hindsightVersion: '0.5.0' })
    const file = bundle.ok ? encodeTraceFileSync(bundle.bundle) : bundle
    if (!file.ok) throw new Error(file.error)
    const { store } = setup(memoryStorage(), undefined, true)

    // Act
    await store.getState().openTraceFile(file.bytes)

    // Assert
    const state = store.getState()
    expect(state).toMatchObject({ input: 'a\nb\n', recordedInput: 'a\nb\n', time: 4 })
    expect(state.recording?.outputs.map((event) => event.text)).toEqual(['a', 'b'])
    expect(isStale(state)).toBe(false)
  })
})

describe('links with an input', () => {
  test('carry it after the program and the moment', () => {
    const fragment = shareFragment(READER, 7, 'é\nb\n')!
    expect(fragment).toMatch(/^#src=[\w-]+&t=7&in=[\w-]+$/)
    expect(momentFromFragment(fragment)).toEqual({ source: READER, time: 7, input: 'é\nb\n' })
    const link = appLink(READER, 7, 'x')!
    expect(momentFromFragment(fragmentOfAppLink(link)!)?.input).toBe('x')
  })

  test('look as they always did without one, and ignore a damaged one', () => {
    expect(shareFragment('p', 1, '')).toBe(shareFragment('p', 1))
    expect(momentFromFragment(`${shareFragment('p', 1)}&in=%%`)).toEqual({ source: 'p', time: 1 })
  })

  test('count it towards their size', () => {
    expect(shareFragment('p', null, 'x'.repeat(MAX_SHARED_SOURCE_LENGTH))).toBeNull()
  })
})

test('the analysis worker records a run again with its input', () => {
  // Arrange
  const compiled = compile(READER)
  if (!compiled.ok) throw new Error('does not compile')

  // Act
  const run = describeRun(record(compiled.program, { input: 'a\nb\n' }))!
  const again = recreateRun(run)

  // Assert
  expect(run.input).toBe('a\nb\n')
  expect(again.ok && again.recording.outputs.map((event) => event.text)).toEqual(['a', 'b'])
  expect(again.ok && runInput(again.recording)).toBe('a\nb\n')
  expect('input' in describeRun(record(compiled.program))!).toBe(false)
})
