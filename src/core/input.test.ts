import { describe, expect, test } from 'vitest'
import {
  compile,
  type Program,
  readsInput,
  record,
  recordAsync,
  type Recording,
  type RecordOptions,
  run,
} from './index'
import { inputLines } from './input-text'
import { digest } from './testing/vm-digest'
import { replayAccess } from './recorder'

const ECHO = `var seen = []
var line = input()
while line != nil {
  push(seen, line)
  print(line)
  line = input()
}
print(len(seen))
`
const WORDS = 'one\ntwo\nthree\n'

function program(source: string): Program {
  const compiled = compile(source)
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
  return compiled.program
}

function recorded(source: string, options: RecordOptions = {}): Recording {
  return record(program(source), options)
}

const texts = (recording: Recording) => recording.outputs.map((event) => event.text)

/** The value of global `name` at `t`, as the inspector previews it. */
function globalAt(recording: Recording, t: number, name: string): unknown {
  return recording.stateAt(t).globals.find((g) => g.name === name)?.value
}

describe('inputLines (SPEC §10.2)', () => {
  test.each([
    ['', []],
    ['\n', ['']],
    ['a', ['a']],
    ['a\nb', ['a', 'b']],
    ['a\nb\n', ['a', 'b']],
    ['a\n\n', ['a', '']],
    ['a\r\nb\rc\n', ['a', 'b', 'c']],
    ['\uFEFFa\nb', ['a', 'b']],
    ['\uFEFF', []],
  ])('%j holds %j', (text, lines) => {
    expect(inputLines(text)).toEqual(lines)
  })
})

describe('runs with an input', () => {
  test('run, record and recordAsync read the same lines', async () => {
    // Arrange
    const echo = program(ECHO)

    // Act
    const fast = run(echo, { input: WORDS })
    const recording = record(echo, { input: WORDS })
    const sliced = await recordAsync(echo, { input: WORDS })

    // Assert
    expect(fast.outputs.map((event) => event.text)).toEqual(['one', 'two', 'three', '3'])
    expect(texts(recording)).toEqual(['one', 'two', 'three', '3'])
    expect(texts(sliced)).toEqual(['one', 'two', 'three', '3'])
    expect(recording.length).toBe(fast.steps)
  })

  test('without an input there is nothing to read', () => {
    expect(texts(recorded(ECHO))).toEqual(['0'])
  })

  test('seeking backwards and forwards finds the same line at the same step', () => {
    // Arrange: snapshots at almost every step, so seeks restore in the middle of the input.
    const recording = recorded(ECHO, { input: WORDS })
    const forwards: unknown[] = []
    for (let t = 0; t <= recording.length; t++) forwards.push(globalAt(recording, t, 'line'))

    // Act: a new recording, seeked from the end, so no view is cached.
    const again = recorded(ECHO, { input: WORDS })
    const backwards: unknown[] = []
    for (let t = again.length; t >= 0; t--) backwards.unshift(globalAt(again, t, 'line'))

    // Assert
    expect(backwards).toEqual(forwards)
  })

  test('the place in the input is part of a snapshot', () => {
    // Arrange
    const access = replayAccess(recorded(ECHO, { input: WORDS }))!
    const vm = access.newSeeker().positionAt(12)
    const snapshot = vm.snapshot()
    const before = digest(vm)

    // Act
    vm.runUntil(access.core.length)
    expect(digest(vm)).not.toBe(before)
    vm.restore(snapshot)

    // Assert
    expect(digest(vm)).toBe(before)
    expect(before).toMatch(/ input=1 /)
  })

  test('a what-if goes on reading where the run was', () => {
    // Arrange: just after the second line was read.
    const recording = recorded(ECHO, { input: WORDS })
    const target = { kind: 'global', name: 'line' } as const
    const at = recording.history(target, recording.length).events[1]!.time + 1

    // Act
    const fork = recording.fork(at, { target, value: 'changed' })

    // Assert
    if (!fork.ok) throw new Error(fork.error.message)
    expect(texts(fork.recording)).toEqual(['one', 'changed', 'three', '3'])
  })

  test('a run paused at its step limit goes on reading when it is extended', () => {
    const paused = recorded(ECHO, { input: WORDS, maxSteps: 20 })
    expect(paused.outcome.kind).toBe('step-limit')
    expect(texts(paused.extend(1000))).toEqual(['one', 'two', 'three', '3'])
  })

  test('where a value came from leads to the line that read it', () => {
    const recording = recorded('let name = input()\nprint(name)\n', { input: 'Ada' })
    const origin = recording.origin({ kind: 'global', name: 'name' }, recording.length)
    expect(origin).toMatchObject({ kind: 'declare', value: 'Ada' })
  })
})

describe('readsInput', () => {
  test.each([
    ['print(input())', true],
    ['fn f() { |x| [x, input_lines()] }', true],
    ['let read = input', true],
    ['print("input()") // input()', false],
    ['fn input() { 1 }\nprint(input())', false],
    ['fn f(input) { input }\nprint(f(1))', false],
  ])('%s: %s', (source, expected) => {
    expect(readsInput(program(source))).toBe(expected)
  })
})
