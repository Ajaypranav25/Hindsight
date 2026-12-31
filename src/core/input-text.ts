/**
 * A run's input as lines (SPEC §10.2). Lines end at `\n`, `\r\n` or `\r`, as in source text; a
 * terminator at the very end does not begin another line, and a byte-order mark at the start (files
 * saved on Windows) is ignored.
 */
export function inputLines(text: string): string[] {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = body.split(/\r\n|\n|\r/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}
