/** Everything that records a run again must give it the run's input (SPEC §10.2). */
import { gzipSync, gunzipSync } from 'node:zlib'
import { describe, expect, test } from 'vitest'
import {
  callTree,
  compile,
  decodeTraceFileSync,
  encodeTraceFileSync,
  exploreSchedules,
  inferContracts,
  MAX_TRACE_INPUT_LENGTH,
  openTraceBundle,
  type Program,
  record,
  type Recording,
  type RecordOptions,
  repairSearch,
  runInput,
  traceBundle,
  type TraceBundle,
  validateBundle,
} from './index'

const SUM = `var total = 0
for line in input_lines() { total += num(line) }
print(total)
`

function program(source: string): Program {
  const compiled = compile(source)
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
  return compiled.program
}

function recorded(source: string, options: RecordOptions = {}): Recording {
  return record(program(source), options)
}

function bundleOf(recording: Recording, base?: Recording): TraceBundle {
  const result = traceBundle({ recording, base, time: 3, hindsightVersion: '0.5.0' })
  if (!result.ok) throw new Error(result.error)
  return result.bundle
}

const texts = (recording: Recording) => recording.outputs.map((event) => event.text)

describe('trace files', () => {
  test('carry the input, so opening one reads the same lines', () => {
    // Arrange
    const bundle = bundleOf(recorded(SUM, { input: '3\n4\n' }))

    // Act
    const file = encodeTraceFileSync(bundle, (bytes) => gzipSync(bytes))
    if (!file.ok) throw new Error(file.error)
    const decoded = decodeTraceFileSync(file.bytes, (bytes) => gunzipSync(bytes))
    if (!decoded.ok) throw new Error(decoded.error)
    const opened = openTraceBundle(decoded.bundle)

    // Assert
    expect(decoded.bundle.input).toBe('3\n4\n')
    if (!opened.ok) throw new Error(opened.error)
    expect(opened.verification).toEqual({ verified: true })
    expect(texts(opened.recording)).toEqual(['7'])
    expect(runInput(opened.recording)).toBe('3\n4\n')
  })

  test('replay a what-if made after reading', () => {
    // Arrange
    const base = recorded(SUM, { input: '3\n4\n5\n' })
    const target = { kind: 'global', name: 'total' } as const
    const at = base.history(target, base.length).events[1]!.time + 1
    const fork = base.fork(at, { target, value: 100 })
    if (!fork.ok) throw new Error(fork.error.message)

    // Act
    const opened = openTraceBundle(bundleOf(fork.recording, base))

    // Assert
    if (!opened.ok) throw new Error(opened.error)
    expect(opened.verification).toEqual({ verified: true })
    expect(texts(opened.recording)).toEqual(['109'])
  })

  test('of a run without input have no input field, as before programs could read any', () => {
    // Arrange
    const bundle = bundleOf(recorded('print(1)\n'))

    // Assert
    expect('input' in bundle).toBe(false)
    expect(validateBundle(JSON.parse(JSON.stringify(bundle)))).toEqual(bundle)
  })

  test('check the input they carry', () => {
    const bundle = bundleOf(recorded(SUM, { input: '1\n' }))
    const invalid = (input: unknown) => validateBundle({ ...bundle, input })
    expect(invalid(7)).toBe('input must be a string')
    expect(invalid(null)).toBe('input must be a string')
    expect(invalid('x'.repeat(MAX_TRACE_INPUT_LENGTH + 1))).toBe('input must be a string')
  })

  test('are refused for an input that is too long', () => {
    const recording = recorded('print(1)\n', { input: 'x'.repeat(MAX_TRACE_INPUT_LENGTH + 1) })
    expect(traceBundle({ recording, time: 0, hindsightVersion: '0.5.0' })).toEqual({
      ok: false,
      error: 'the input is too long to save as a trace',
    })
  })
})

describe('analyses that record the program again', () => {
  test('repair mutants read the same input', () => {
    // Arrange: the index is off by one, which only shows when there is input.
    const source = `let lines = input_lines()
var i = 0
while i <= len(lines) {
  print(lines[i])
  i += 1
}
`
    const recording = recorded(source, { input: 'a\nb\n' })
    expect(recording.outcome.kind).toBe('error')

    // Act
    const search = repairSearch(recording, { kind: 'crash' })
    let step = search.next()
    while (!step.done) step = search.next()

    // Assert
    const { repairs } = step.value
    expect(repairs.map((repair) => repair.source)).toContain(source.replace('<=', '<'))
  })

  test('contract inference checks its clauses against the same input', () => {
    // Arrange
    const source = `fn double(x) { x * 2 }
for line in input_lines() { print(double(num(line))) }
`
    const recording = recorded(source, { input: '1\n2\n3\n4\n5\n' })

    // Act
    const result = inferContracts(recording, callTree(recording))

    // Assert
    expect(result.verified).toBe(true)
    expect(result.functions.map((found) => found.name)).toEqual(['double'])
  })

  test('the race finder gives every schedule the same input', () => {
    // Arrange
    const source = `let out = []
fn reader() { push(out, input()) }
let tasks = [spawn(reader), spawn(reader)]
each(tasks, wait)
print(len(out), sort(out))
`

    // Act
    const found = exploreSchedules(program(source), { runs: 5, input: 'x\ny\n' })

    // Assert
    expect(found.groups.map((group) => texts(group.recording))).toEqual([['2 ["x", "y"]']])
  })
})
