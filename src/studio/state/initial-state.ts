import { readJson } from '../lib/storage'
import { INITIAL_BUG_FINDER } from './bug-finder'
import { INITIAL_LAB } from './lab'
import { DEFAULT_SETTINGS, STORAGE_KEYS, storedSettings } from './defaults'
import type { Example, KeyValueStorage, StudioState } from './types'

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

export interface Startup {
  /** A program carried by a share link, if the page was opened with one. */
  readonly sharedSource: string | null
  /** The pen's step from a moment link (`#src=...&t=N`), placed after the first recording. */
  readonly sharedTime?: number | null
  /** The text the linked program reads, when the link carries one. */
  readonly sharedInput?: string
}

const FALLBACK_SOURCE = 'print("Hello, Hindsight!")\n'

export const UNFINISHED_RUN_NOTICE = 'The last run did not finish. Press Run to try again.'

/** True when the previous page's recording never completed (it froze or crashed the tab). */
export function lastRunUnfinished(storage: KeyValueStorage): boolean {
  return storage.read(STORAGE_KEYS.runInProgress) !== null
}

/** The opening program's input: from the same place as the program itself. */
function openingInput(storage: KeyValueStorage, first: Example | null, startup: Startup): string {
  if (startup.sharedSource !== null) return startup.sharedInput ?? ''
  if (storage.read(STORAGE_KEYS.source) !== null) return storage.read(STORAGE_KEYS.input) ?? ''
  return first?.input ?? ''
}

/** Chooses the opening program: a shared link wins, then the last session, then the first example. */
export function initialState(
  storage: KeyValueStorage,
  examples: readonly Example[],
  startup: Startup,
): StudioState {
  const stored = storage.read(STORAGE_KEYS.source)
  const first = examples[0] ?? null
  const source = startup.sharedSource ?? stored ?? first?.source ?? FALLBACK_SOURCE
  const exampleId = examples.find((example) => example.source === source)?.id ?? null
  return {
    source,
    input: openingInput(storage, first, startup),
    programLoads: 0,
    exampleId,
    compile: null,
    recording: null,
    recordedSource: null,
    recordedInput: '',
    status: { kind: 'idle' },
    time: 0,
    selectedFrameUid: null,
    breakpoints: new Set<number>(),
    watch: null,
    playing: false,
    settings:
      storedSettings(readJson(storage, STORAGE_KEYS.settings, isObject)) ?? DEFAULT_SETTINGS,
    hintDismissed: storage.read(STORAGE_KEYS.hintDismissed) === 'true',
    tour: null,
    notice: lastRunUnfinished(storage) ? { text: UNFINISHED_RUN_NOTICE, tone: 'error' } : null,
    originMark: null,
    previousSource: storage.read(STORAGE_KEYS.previousSource),
    previousInput: storage.read(STORAGE_KEYS.previousInput) ?? '',
    whatIf: null,
    bugFinder: INITIAL_BUG_FINDER,
    lab: INITIAL_LAB,
    editRun: null,
  }
}
