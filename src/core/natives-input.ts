/**
 * Input natives (SPEC §9.2, §10.2): `input` and `input_lines` read the text the run was given. The
 * text is part of the run's description, like its seed, so every replay reads the same lines.
 */
import type { NativeContext, Value } from './runtime-types'
import type { NativeTable } from './natives-args'

function input(ctx: NativeContext): Value {
  const line = ctx.nextInputLine()
  if (line !== null) ctx.charge(line.length)
  return line
}

function inputLines(ctx: NativeContext): Value {
  const lines = ctx.restOfInput()
  let units = 0
  for (const line of lines) units += line.length
  ctx.charge(units)
  return ctx.newList(lines)
}

export const INPUT_NATIVES: NativeTable = {
  input: { min: 0, max: 0, fn: input },
  input_lines: { min: 0, max: 0, fn: inputLines },
}
