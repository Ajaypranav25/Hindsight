/** The MCP tools' `input` argument: the text a recorded program reads (SPEC §10.2). */
import { describe, expect, test } from 'vitest'
import { McpServer } from './mcp'
import { MAX_INPUT_LENGTH } from './mcp-shared'

function call(server: McpServer, name: string, args: object) {
  const reply = server.handle({
    jsonrpc: '2.0',
    id: 'i',
    method: 'tools/call',
    params: { name, arguments: args },
  }) as { result: { content: { text: string }[]; isError: boolean } }
  const { text } = reply.result.content[0]!
  return {
    isError: reply.result.isError,
    text,
    body: reply.result.isError ? null : JSON.parse(text),
  }
}

const LAST = `let lines = input_lines()
fn last(xs) { xs[len(xs) - 0] }
print(last(lines))
`
const LAST_FIXED = LAST.replace('- 0', '- 1')
const INPUT = 'a\nb\n'

const lines = (body: { output: { text: string }[] }) => body.output.map((line) => line.text)

describe('MCP input', () => {
  test('run_trace gives the program its input, and a trace keeps it', () => {
    // Arrange
    const server = new McpServer('0')

    // Act
    const run = call(server, 'run_trace', { source: LAST_FIXED, input: INPUT })
    const file = call(server, 'export_trace', { trace_id: run.body.trace_id })
    const opened = call(server, 'open_trace', { trace_file: file.body.trace_file })

    // Assert
    expect(lines(run.body)).toEqual(['b'])
    expect(opened.body.verified).toBe(true)
  })

  test('verify_patch runs the patched program on what the original read', () => {
    // Arrange
    const server = new McpServer('0')
    const original = call(server, 'run_trace', { source: LAST, input: INPUT })
    expect(original.body.outcome.kind).toBe('error')

    // Act
    const { body } = call(server, 'verify_patch', {
      trace_id: original.body.trace_id,
      patched_source: LAST_FIXED,
    })

    // Assert
    expect(body.verdict).toBe('fixed')
    expect(body.diff.output_diff).toEqual(['+ b'])
  })

  test('diff_runs gives a program compared with a trace the same input, on either side', () => {
    // Arrange
    const server = new McpServer('0')
    const { trace_id } = call(server, 'run_trace', { source: LAST_FIXED, input: INPUT }).body

    // Act, Assert
    for (const args of [
      { trace_a: trace_id, source_b: LAST_FIXED },
      { source_a: LAST_FIXED, trace_b: trace_id },
      { source_a: LAST_FIXED, source_b: LAST_FIXED, input: INPUT },
    ]) {
      expect(call(server, 'diff_runs', args).body.same).toBe(true)
    }
    const other = call(server, 'diff_runs', {
      trace_a: trace_id,
      source_b: LAST_FIXED,
      input: 'c\n',
    })
    expect(other.body.same).toBe(false)
  })

  test('explore_schedules reads the input of its trace', () => {
    const server = new McpServer('0')
    const { trace_id } = call(server, 'run_trace', { source: LAST_FIXED, input: INPUT }).body
    const { body } = call(server, 'explore_schedules', { trace_id, runs: 2 })
    expect(body.groups[0].outputs ?? body.groups[0].output).toEqual(['b'])
  })

  test('a bad input is a tool error', () => {
    const server = new McpServer('0')
    expect(call(server, 'run_trace', { source: LAST, input: 5 })).toMatchObject({
      isError: true,
      text: expect.stringContaining('input must be a string'),
    })
    expect(
      call(server, 'run_trace', { source: LAST, input: 'x'.repeat(MAX_INPUT_LENGTH + 1) }),
    ).toMatchObject({ isError: true, text: expect.stringContaining('input is too long') })
  })
})
