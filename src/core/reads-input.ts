/** Whether a program can read its input (SPEC §10.2), told from its bytecode. */
import { builtinIndex } from './builtin-names'
import { instructionLength, Op, type Program } from './bytecode'

const READERS: ReadonlySet<number> = new Set([builtinIndex('input'), builtinIndex('input_lines')])

/**
 * True when some code of `program` names `input` or `input_lines` and means the builtin (a variable
 * of that name is not one), whether or not a run gets there.
 */
export function readsInput(program: Program): boolean {
  return program.protos.some(({ code, constants }) => {
    for (let ip = 0; ip < code.length; ip += instructionLength(code, ip, constants)) {
      if (code[ip] === Op.GetBuiltin && READERS.has(code[ip + 1]!)) return true
    }
    return false
  })
}
