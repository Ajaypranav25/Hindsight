/** `--input`: the text a program reads (SPEC §10.2), for every command that runs one. */
import { describe, expect, test } from 'vitest'
import { decodeTraceFileSync } from '../core/index'
import { gunzipSync } from 'node:zlib'
import { parseArgs } from './args'
import type { CliIO } from './io'
import { main } from './main'

const SUM = `fn add(total, line) { total + num(line) }
var total = 0
for line in input_lines() { total = add(total, line) }
if total > 10 {
  print("big")
}
print("total {total}")
`
const CRASH = `let lines = input_lines()
var i = 0
while i <= len(lines) {
  print(lines[i])
  i += 1
}
`

function cli(args: string[], files: Record<string, string>, stdin?: string) {
  const out: string[] = []
  const err: string[] = []
  const written = new Map<string, Uint8Array>()
  const io: CliIO = {
    color: false,
    readFile(path) {
      const content = files[path]
      if (content === undefined) throw new Error('no such file')
      return content
    },
    readBytes(path) {
      const bytes = written.get(path)
      if (bytes === undefined) throw new Error('no such file')
      return bytes
    },
    writeBytes: (path, bytes) => void written.set(path, bytes),
    ...(stdin === undefined ? {} : { readStdin: () => stdin }),
    listFiles: () => [],
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
  }
  const run = (next: string[]) => {
    out.length = 0
    err.length = 0
    const code = main(next, io)
    return { code, out: out.join(''), err: err.join('') }
  }
  return { ...run(args), written, again: run }
}

const FILES = { 'sum.sight': SUM, 'crash.sight': CRASH, 'n.txt': '3\r\n4\r\n', 'big.txt': '30\n' }

describe('--input arguments', () => {
  test('are carried by every command that runs a program', () => {
    for (const args of [
      ['run', 'a.sight'],
      ['replay', 'a.sight', '--at', '1'],
      ['record', 'a.sight'],
      ['why', 'a.sight', '--line', '1', '--name', 'x'],
      ['whatif', 'a.sight', '--at', '1', '--set', 'x=1'],
      ['debug', 'a.sight'],
      ['solve', 'a.sight', '--no-crash'],
      ['query', 'a.sight', 'when x > 1'],
      ['whynot', 'a.sight', '--line', '1'],
      ['slice', 'a.sight'],
      ['repair', 'a.sight'],
      ['diff', 'a.sight', 'b.sight'],
      ['profile', 'a.sight'],
      ['infer', 'a.sight'],
      ['races', 'a.sight'],
    ]) {
      expect(parseArgs([...args, '--input', 'n.txt'])).toMatchObject({
        ok: true,
        command: { kind: args[0], input: 'n.txt' },
      })
    }
  })

  test('are refused where nothing runs, and where they are incomplete', () => {
    const error = (args: string[]) => {
      const parsed = parseArgs(args)
      return parsed.ok ? null : parsed.error
    }
    expect(error(['check', 'a.sight', '--input', 'n.txt'])).toBe(
      "option '--input' does not apply to 'check'",
    )
    expect(error(['run', 'a.sight', '--input'])).toBe("option '--input' needs a value")
    expect(error(['run', 'a.sight', '--input='])).toBe("option '--input' needs a file name")
    expect(error(['run', 'a.sighttrace', '--input', 'n.txt'])).toBe(
      'a trace file brings its own input, step limit, seed and schedule: drop --input',
    )
    expect(error(['debug', 'a.sight', '--input', '-'])).toBe(
      "'debug' reads your answers from standard input: give --input a file",
    )
  })
})

describe('commands with --input', () => {
  test('run reads a file, standard input, or nothing', () => {
    expect(cli(['run', 'sum.sight', '--input', 'n.txt'], FILES).out).toBe('total 7\n')
    expect(cli(['run', 'sum.sight', '--input', '-'], FILES, '1\n1\n').out).toBe('total 2\n')
    expect(cli(['run', 'sum.sight'], FILES).out).toBe('total 0\n')
  })

  test('says why an input cannot be read', () => {
    expect(cli(['run', 'sum.sight', '--input', 'gone.txt'], FILES)).toMatchObject({
      code: 1,
      out: '',
      err: "error: cannot read the input 'gone.txt': no such file\n",
    })
    expect(cli(['run', 'sum.sight', '--input', '-'], FILES)).toMatchObject({
      code: 1,
      err: 'error: cannot read standard input: it is not available here\n',
    })
  })

  test('record saves the input in the trace, and the trace replays with it', () => {
    // Act
    const saved = cli(['record', 'sum.sight', '--input', 'n.txt'], FILES)

    // Assert
    const decoded = decodeTraceFileSync(saved.written.get('sum.sighttrace')!, (bytes) =>
      gunzipSync(bytes),
    )
    expect(decoded.ok && decoded.bundle.input).toBe('3\r\n4\r\n')
    expect(saved.again(['run', 'sum.sighttrace'])).toEqual({ code: 0, out: 'total 7\n', err: '' })
  })

  test('replay, why and profile show the run with that input', () => {
    const replay = cli(['replay', 'sum.sight', '--at', '9999', '--input', 'n.txt'], FILES)
    expect(replay.out).toContain('total = 7')
    const why = cli(
      ['why', 'sum.sight', '--line', '2', '--name', 'total', '--input', 'n.txt'],
      FILES,
    )
    expect(why.out.match(/total = \d+/g)).toEqual(['total = 0', 'total = 3', 'total = 7'])
    const profile = cli(['profile', 'sum.sight', '--input', 'n.txt'], FILES)
    expect(profile.out).toMatch(/add/)
  })

  test('whynot repeats the option in its replay hint', () => {
    const result = cli(['whynot', 'sum.sight', '--line', '5', '--input', 'n.txt'], FILES)
    expect(result.out).toMatch(/hindsight replay sum\.sight --input n\.txt --at \d+/)
  })

  test('diff gives both programs the same input', () => {
    // Arrange
    const files = { ...FILES, 'other.sight': SUM.replace('total + num(line)', 'total - num(line)') }

    // Act
    const same = cli(['diff', 'sum.sight', 'sum.sight', '--input', 'n.txt'], files)
    const differs = cli(['diff', 'sum.sight', 'other.sight', '--input', 'n.txt'], files)

    // Assert
    expect(same.code).toBe(0)
    expect(differs.code).toBe(1)
    expect(differs.out).toContain('total -7')
  })

  test('repair and slice work on the crash the input causes', () => {
    const repair = cli(['repair', 'crash.sight', '--input', 'n.txt'], FILES)
    expect(repair.out).toContain('while i < len(lines)')
    const slice = cli(['slice', 'crash.sight', '--input', 'n.txt'], FILES)
    expect(slice.code).toBe(0)
    expect(slice.out).toContain('input_lines()')
  })
})
