# Hindsight Architecture

Version 0.5. **Normative for internal contracts.** `docs/SPEC.md` defines the language; this document
defines how the implementation is split into modules and the exact contracts between them. Contract
types live in code and are the source of truth for shapes:

| contract file               | defines                                                             |
| --------------------------- | ------------------------------------------------------------------- |
| `src/core/span.ts`          | `Span`, `LineIndex`                                                 |
| `src/core/diagnostics.ts`   | `Diagnostic`, error codes, "did you mean" helpers                   |
| `src/core/tokens.ts`        | `Token`, `TokenKind`                                                |
| `src/core/ast.ts`           | the AST                                                             |
| `src/core/bytecode.ts`      | opcodes, `FunctionProto`, `Program`, pattern descriptors            |
| `src/core/builtin-names.ts` | the builtin table order                                             |
| `src/core/runtime-types.ts` | runtime values, frames, `VM`, `VMHooks`, `NativeContext`, `Library` |
| `src/core/api-types.ts`     | `Recording`, `StateView`, provenance and navigation types           |

---

## 1. Repository layout

```
docs/                 SPEC.md (language), ARCHITECTURE.md (this file)
src/core/             the language; zero runtime dependencies; no DOM, no Node APIs
  span.ts diagnostics.ts tokens.ts lexer.ts ast.ts parser*.ts ast-print.ts
  bytecode.ts compiler/ disasm.ts verify.ts
  builtin-names.ts runtime-types.ts values.ts natives*.ts prelude.ts library.ts vm*.ts
  recorder*.ts navigator*.ts provenance*.ts inspector*.ts api-types.ts index.ts
  testing/            test-only helpers (bytecode assembler, fixtures)
src/conformance/      the corpus annotation parser and checker (shared by tests and the CLI)
src/cli/              the `hindsight` command-line tool (Node)
src/studio/           the web studio (React + CodeMirror 6 + zustand)
tests/lang/**.sight   the conformance corpus (§10.2)
tests/*.test.ts       cross-module tests (corpus runner, time-travel properties, API)
e2e/                  Playwright tests for the studio
examples/             gallery programs shown in the studio
editors/vscode/       the VS Code extension (§12); its own package.json and node_modules
desktop/              the desktop app (§13, Electron); its own package.json and node_modules
```

Module dependency direction (no cycles):

```
span ← diagnostics ← tokens ← lexer ← parser(ast) ← compiler(bytecode, builtin-names)
runtime-types ← values ← natives ← vm(bytecode)      library(compiler, vm, natives, prelude)
recorder(vm) ← navigator, provenance, inspector     index(all of the above)
```

The compiler never imports `library.ts`; `vm*.ts` never imports `library.ts` or the compiler.
`index.ts` wires them together.

## 2. Conventions

- TypeScript strict mode, ES2022, ESM, no default exports, `import type` for type-only imports
  (`verbatimModuleSyntax`). Prettier formats everything (`npm run format`).
- `src/core` must type-check without DOM or Node types (`tsconfig.core.json`). Host facilities
  (timers, `MessageChannel`) are reached through `globalThis` with narrow local interfaces.
- **Mutation policy.** Application and UI state is immutable (new objects, never in-place edits).
  The VM, recorder and compiler internals are deliberately imperative for speed: they own their
  mutable state and never expose it for writing. Everything a module returns to callers (AST,
  `Program`, `StateView`, events) is treated as immutable by every consumer.
- Errors: internal invariant violations throw `InternalError` (a bug). User-facing problems are
  `Diagnostic`s (compile time) or runtime errors (`RuntimeErrorInfo`). Nothing user-triggered may
  throw a raw JavaScript exception out of `lex`, `parse`, `compile`, `run` or `record` — including
  stack overflows: algorithms over user data (show, repr, equals, snapshot, restore, heap walks) use
  explicit work stacks, never JavaScript recursion proportional to nesting depth.
- No `console.log` in `src/core` or `src/studio`. Files stay under 800 lines; split by
  responsibility.
- Unit tests sit next to their module (`lexer.test.ts`), use Vitest, Arrange–Act–Assert, and
  descriptive names.

## 3. Pipeline

```
source ──lex──▶ tokens ──parse──▶ AST ──compile──▶ Program (FunctionProtos + debug info)
                                                      │
                     library (prelude, natives) ──────┤
                                                      ▼
                              VM ◀── recorder (trace, snapshots, events) ──▶ Recording
                                                     ├─ navigator (step / continue)
                                                     ├─ provenance (origin / history)
                                                     └─ inspector (StateView, objectAt)
```

## 4. Front end

### 4.1 Lexer — `lex(source): LexResult`

`LexResult = { tokens: Token[]; comments: Span[]; diagnostics: Diagnostic[] }`.

- Implements SPEC §2 exactly, including §2.8 (every E001/E003/E004; at most one of E002/E005/E006 at
  end of file). `comments` lists every comment's span (the studio highlights them).
- Always ends with one `EOF` token, span `[len, len]`. An E004 run is emitted as one `Number` token
  covering the run with value `NaN`. Never throws.

### 4.2 Parser — `parse(source): ParseResult`

`ParseResult = { program: ast.Program; diagnostics: Diagnostic[] }`.

- `parse` lexes internally. If the lexer reported anything, it returns those diagnostics and an empty
  program without parsing.
- Recursive descent over SPEC §3. **Newline sensitivity** (§3.2) uses a context stack: push
  `sensitive` for the program top level, every block and the braces of a `match`; push `insensitive`
  for `( )`, `[ ]`, record-literal braces and string interpolations; everything else inherits.
- **No recovery.** The first syntax error (E010, E011, E015 `invalid pattern`, E018, E028) stops
  parsing; `parse` returns exactly that one diagnostic (SPEC §3.5, §11.2).
- **Checks after parsing** (E012, E013, E014, E015 alternatives, E016, E017, E019, E023, E027) are
  recorded while parsing without stopping. They are returned, sorted, only when no syntax error
  occurred (SPEC §3.6).
- **Nesting limits** (E028): count open brackets, braces, blocks, interpolations and prefix
  operators (limit 256) and track each node's tree depth (limit 512), so the parser and every later
  recursive pass stay far from the JavaScript stack limit.
- Diagnostic spans follow the anchor column of SPEC §11.1 (EOF findings use the empty span just after
  the last non-whitespace character).
- **Pipes**: a pipe whose right side is a `Call` inserts the left operand as that call's first
  argument; otherwise it becomes `Call(rhs, [lhs])`. The call's `span` covers the whole pipe
  expression; `pipe = true`; `pipeSpan` runs from the `|>` token to the end of the right side.
- `Member.accessSpan` runs from the `.` to the end of the name.
- `ast-print.ts`: `printAst(node)` gives a compact S-expression for tests.

### 4.3 Compiler — `compileProgram(ast, options): CompileOutput`

`options = { source: string; mode: 'main' | 'library'; firstProtoId: number }`,
`CompileOutput = { program: Program | null; diagnostics: Diagnostic[] }`, exported from
`src/core/compiler/index.ts`.

The compiler reports the name stage of SPEC §11.2 (E020, E021, E022, E024, E025, E026; every
occurrence; sorted). Each function being compiled has a `FunctionState` with scopes, upvalues, the
code under construction, debug tables and the **tracked stack depth**. Protos are numbered
`firstProtoId, firstProtoId + 1, …` in creation order, script first.

#### 4.3.1 Stack depth and slots

- Every frame's stack region starts with slot 0 = the callee closure, then parameters in slots
  `1..arity`. The compiler tracks `depth` = number of values in the region (initially `1 + arity`).
- Every emitted instruction updates `depth` by its stack effect (§5.2). At control-flow joins the
  depths of all incoming paths are equal. `Return`, `Jump` and `NoMatch` are terminators: the depth
  after them is whatever the join or the next label requires.
- **A local's slot is the depth position its value occupies**: after the initializer leaves `m`
  binding values on the stack, those locals get slots `depth - m … depth - 1`. Temporaries may sit
  below a block's locals (`1 + if c { let z = 2; z } else { 0 }`): slots are depth positions, not
  local counts.
- After `return`, `break` or `continue`, the following code in the same block is unreachable; keep
  tracking `depth` as if the statement had not changed it.

#### 4.3.2 Scopes and live ranges

- A scope records `startDepth` and its locals. The operand of the scope-closing instruction is
  computed from depths, never from a count of registered locals: `PopN (depth − startDepth)` in
  statement mode, `EndScope (depth − startDepth − 1)` in value mode (the kept value is on top).
  `Declare 0`, `PopN 0` and `EndScope 0` are never emitted.
- **Value-mode block end** (the block's value is needed): `EndScope n`. **Statement-mode block end**
  (loop bodies, statement-level blocks): `PopN n`.
- **Live ranges** (`LocalInfo.startIp/endIp`): `startIp` is the ip just after the `Declare` (or the
  instruction that pushed a hidden local). `endIp` is the ip just after the scope-closing
  instruction emitted at the end of that scope's code: the block's `EndScope`/`PopN`, a match arm's
  `EndScope m`, the for-iteration `PopN m`, the `L_x: Pop` of `$iter`, the `L_end: EndScope 1` of
  `$subject`. A `PopN` emitted by `break`, `continue` or a failed guard never ends a live range (the
  inspector also hides slots above the frame's current stack top). A binding may have several
  `LocalInfo` entries, one per contiguous range: each binding of a guarded arm gets a second entry
  covering the guard-failure `PopN` (`[L_gf, L_gf + 2)`).
- The function body block is a scope nested inside the parameter scope: its `EndScope` never removes
  parameters, `$argI` slots or prologue bindings, whose `endIp` is `code.length`.
- Globals are only created by statements directly at top level in `mode: 'main'`.

#### 4.3.3 Emission recipes

The recipes are exact: no peephole optimization (instruction counts are observable through
`steps()` and the debugger). `d` is the tracked depth when the construct starts. "stmtStart" marks a
step-over-able unit (§4.3.5).

| construct                                                     | code                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| program (`main`)                                              | statements…; `Nil`; `Return`                                                                                                                                                                                                                                                                                                           |
| expression statement (including statement-level `if`/`match`) | expr; `Pop`                                                                                                                                                                                                                                                                                                                            |
| `let/var x = e` (local)                                       | e; `Declare 1`                                                                                                                                                                                                                                                                                                                         |
| `let/var PAT = e` (local, destructuring)                      | e; `Destructure k`; `Declare m` (omitted when `m == 0`)                                                                                                                                                                                                                                                                                |
| `let _ = e`                                                   | e; `Pop`                                                                                                                                                                                                                                                                                                                               |
| `let/var x = e` (global)                                      | e; `DefineGlobal name`                                                                                                                                                                                                                                                                                                                 |
| `let/var PAT = e` (global)                                    | e; `Destructure k`; `DefineGlobal` for each binding in **reverse** order                                                                                                                                                                                                                                                               |
| `fn f(...) {...}` (local)                                     | declare `f` first (so the body can capture it); `Closure k …`; `Declare 1`                                                                                                                                                                                                                                                             |
| `fn f(...) {...}` (global)                                    | `Closure k …`; `DefineGlobal f`                                                                                                                                                                                                                                                                                                        |
| `fn f(...) {...}` (library mode, top level)                   | `Closure k …`; `DefineBuiltin b`                                                                                                                                                                                                                                                                                                       |
| `x = e`                                                       | e; `SetLocal`/`SetUpvalue`/`SetGlobal`                                                                                                                                                                                                                                                                                                 |
| `x op= e`                                                     | `Get…`; e; op; `Set…`                                                                                                                                                                                                                                                                                                                  |
| `o.f = e`                                                     | o; e; `SetField f`                                                                                                                                                                                                                                                                                                                     |
| `o.f op= e`                                                   | o; `Dup`; `GetField f`; e; op; `SetField f`                                                                                                                                                                                                                                                                                            |
| `o[i] = e`                                                    | o; i; e; `SetIndex`                                                                                                                                                                                                                                                                                                                    |
| `o[i] op= e`                                                  | o; i; `Dup2`; `GetIndex`; e; op; `SetIndex`                                                                                                                                                                                                                                                                                            |
| `return e` / `return`                                         | e (or `Nil`); `Return`                                                                                                                                                                                                                                                                                                                 |
| `break`                                                       | `PopN (depth − loop.bodyDepth)`; `Jump loop.exit`                                                                                                                                                                                                                                                                                      |
| `continue`                                                    | `PopN (depth − loop.bodyDepth)`; `Jump loop.continue`                                                                                                                                                                                                                                                                                  |
| `while c B`                                                   | `L_c:` c; `JumpIfFalse L_x`; B (statement mode); `Jump L_c`; `L_x:` — the loop context (bodyDepth `d`, continue → `L_c`) covers the condition and the body                                                                                                                                                                             |
| `for p in e B`                                                | e (**outside** the loop context); `IterInit` (hidden local `$iter`); push the loop context (bodyDepth `d + 1`, continue → `L_n`); `L_n: IterNext L_x` [stmtStart]; bind p (`Declare 1` / `Destructure k; Declare m` / `Pop` for `_`); B (statement mode, nested scope); `PopN m` (iteration scope); `Jump L_n`; `L_x: Pop`             |
| block `{…}` (value mode)                                      | statements, the last expression statement's value kept (else `Nil`); `EndScope n`                                                                                                                                                                                                                                                      |
| `if c A else B`                                               | c; `JumpIfFalse L_e`; A; `Jump L_end`; `L_e:` B or `Nil`; `L_end:`                                                                                                                                                                                                                                                                     |
| `a and b` / `a or b`                                          | a; `AndJump L` / `OrJump L`; b; `L:`                                                                                                                                                                                                                                                                                                   |
| `match s { arms }`                                            | s (hidden local `$subject`); for each arm: `L_i: MatchPattern k L_{i+1}` [stmtStart]; `Declare m`; guard? (`guard; JumpIfFalse L_gf`); body [first instr stmtStart]; `EndScope m`; `Jump L_end`; `L_gf: PopN m` (if guarded; falls through to `L_{i+1}`) … `L_n: NoMatch`; `L_end:` (depth `d + 2`, also with zero arms); `EndScope 1` |
| literal                                                       | `Const` / `Nil` / `True` / `False`                                                                                                                                                                                                                                                                                                     |
| template                                                      | for each part in order: non-empty literal → `Const`, expression → its code; `Interp n` (n = values pushed)                                                                                                                                                                                                                             |
| list                                                          | leading plain items; `List n`; then each remaining item: plain → item; `ListAppend` / spread → e; `ListExtend`                                                                                                                                                                                                                         |
| record                                                        | leading plain fields as `Const key`, value; `Record n`; then each remaining: field → `Const key`, value; `RecordSet` / spread → e; `RecordMerge`                                                                                                                                                                                       |
| unary / binary                                                | operands; op (`Range 0` for `..`, `Range 1` for `..=`)                                                                                                                                                                                                                                                                                 |
| `a(b, c)` (incl. pipes)                                       | callee; args…; `Call argc`                                                                                                                                                                                                                                                                                                             |
| `o.f` / `o[i]`                                                | o; `GetField f` / o; i; `GetIndex`                                                                                                                                                                                                                                                                                                     |
| identifier                                                    | `GetLocal` / `GetUpvalue` / `GetGlobal` / `GetBuiltin`                                                                                                                                                                                                                                                                                 |
| function / lambda                                             | a separate `FunctionProto`; in the enclosing function `Closure k (isLocal, index)…`                                                                                                                                                                                                                                                    |
| function body                                                 | parameter prologue: for each parameter `i` that is neither an identifier nor `_`: `GetLocal 1+i`; `Destructure k`; `Declare m` (first prologue instruction is stmtStart); then the body block in value mode (or the expression body, its first instruction stmtStart); `Return`                                                        |
| `requires E` (contracts, SPEC §7.16)                          | after the parameter prologue, before the body, each clause in order: E [first instruction stmtStart]; `Check k` (`ContractConst`)                                                                                                                                                                                                      |
| return in a function with `ensures` clauses                   | at every `return` and at the end of the body: the value; `Declare 1` (`result`, local kind `result`); each `ensures` clause in order: E [stmtStart]; `Check k`; then `Return`. Without `ensures` clauses: a bare `Return`, so contract-free functions compile exactly as before                                                        |

Identifier parameters occupy their slots directly. Every other parameter's slot is a hidden local
`$argI`; `_` parameters get no prologue.

Contract clauses (`compiler/contracts.ts`) compile in a view of the function's scope that holds only
the parameters (plus `result` in `ensures`) and no enclosing loop, so they cannot see the body's
locals and `return` in them is E029. Each clause gets one `ContractConst` (kind, the clause's source
text, the function's display name, the parameters' source texts) shared by every return it guards.

#### 4.3.4 Patterns → `PatternDesc`

Patterns compile to a `PatternDesc` stored in the constant pool (`PatternConst`, see `bytecode.ts`)
with the pattern's exact source text (for R014/R015) and `bindCount`. The VM interprets descriptors
(§6.5). Binding order is SPEC §6.2.

#### 4.3.5 Debug info (per `FunctionProto.debug`)

- `spanStart/spanEnd[i]` for every code index `i` (operand indices repeat their instruction's
  values). Spans implement SPEC §10.4 exactly:
  - binary and unary operators: the whole expression; literals and identifiers: the node;
  - `Call`: the call expression, or for `pipe` calls the `pipeSpan`;
  - `GetField`/`SetField`: `Member.accessSpan`; `GetIndex`/`SetIndex` (including compound
    assignments): the index expression;
  - `Get…`/`Set…` of variables in assignments: the target identifier;
  - `Destructure`: the pattern (for parameters, the parameter's pattern);
  - `Declare`/`DefineGlobal`: the declaring statement;
  - `IterInit`, `IterNext`, the loop's back `Jump` and the exit `Pop`: the `for` header;
  - `ListExtend`/`RecordMerge`: the spread element; `ListAppend`/`RecordSet`: the item;
  - `MatchPattern` and an arm's `Declare`: the arm's pattern; `NoMatch`: the subject;
  - block-ending `EndScope`/`PopN`: the block's closing `}` (1-character span);
  - implicit `Return`: the body's closing `}` or the expression body; the program's final
    `Nil`/`Return`: the empty span at the end of the source;
  - a contract clause's instructions and its `Check`: spans as for any expression, the `Check` the
    clause expression; the `Declare 1` of `result`: the `return` statement (or the body's `}`).
- `stmtStart[i] = 1` for the first instruction of every statement, every `MatchPattern`, the first
  instruction of every arm body, `IterNext`, the first instruction of a lambda's expression body,
  the first instruction of a parameter prologue and the first instruction of every contract clause
  (at each place it runs). Otherwise 0 (and 0 on operand indices).
- `stmtSpanStart/stmtSpanEnd[i]`: the innermost enclosing statement; for `MatchPattern` and arm
  bodies, the arm; for the expression body of a lambda, the body expression; for a contract clause,
  the clause expression.
- `locals` (§4.3.2), `upvalueNames[i]` (the captured variable's name).
- Display names: SPEC §7.12. `FunctionProto.name` is `null` for unnamed functions; the script is
  `kind: 'script'` named `'<top level>'`.

### 4.4 Disassembler and verifier

- `disasm.ts`: `disassemble(target: Program | FunctionProto): string`, one line per instruction:
  `ip  OPNAME operands  ; comment` (constant values, names, jump targets, line numbers), nested protos
  included.
- `verify.ts`: `verifyProto(proto): string[]` and `verifyProgram(program): string[]`: an abstract
  interpreter that reports invalid opcodes or operands, out-of-range constant/local/upvalue/jump
  indices, inconsistent or negative stack depths at joins, debug arrays of the wrong length,
  `stmtStart` on operand indices, locals outside the frame or with inverted ranges, and a `Check`
  whose constant is not a `ContractConst`. The disassembler comments `Check` with the clause
  (`; ensures result >= 0`).

## 5. Bytecode (`src/core/bytecode.ts`)

### 5.1 Encoding

`FunctionProto.code` is a flat `number[]`: each instruction is its opcode followed by its operands,
each operand one array element (no byte packing). Jump targets are **absolute** code indices.

### 5.2 Instruction set

Stack effects are written `( before -- after )`, top of stack on the right.

| op                                  | operands                                               | effect                                               | semantics                                                                            |
| ----------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `Const`                             | k                                                      | `( -- v )`                                           | push `constants[k]` (number or string)                                               |
| `Nil` `True` `False`                | —                                                      | `( -- v )`                                           |                                                                                      |
| `Pop`                               | —                                                      | `( v -- )`                                           |                                                                                      |
| `PopN`                              | n                                                      | `( v1…vn -- )`                                       | close open cells pointing at those slots, then pop n                                 |
| `EndScope`                          | n                                                      | `( x1…xn v -- v )`                                   | close cells for x1…xn, remove them, keep v                                           |
| `Dup`                               | —                                                      | `( a -- a a )`                                       |                                                                                      |
| `Dup2`                              | —                                                      | `( a b -- a b a b )`                                 |                                                                                      |
| `GetLocal` / `SetLocal`             | slot                                                   | `( -- v )` / `( v -- )`                              | `stack[base + slot]`                                                                 |
| `GetUpvalue` / `SetUpvalue`         | i                                                      | `( -- v )` / `( v -- )`                              | the closure's cell i (open: the stack slot; closed: the cell)                        |
| `GetGlobal` / `SetGlobal`           | k (name)                                               | `( -- v )` / `( v -- )`                              | R006 if not yet defined                                                              |
| `DefineGlobal`                      | k (name)                                               | `( v -- )`                                           | define (records a `declare` event)                                                   |
| `GetBuiltin`                        | b                                                      | `( -- v )`                                           | `builtins[b]`                                                                        |
| `DefineBuiltin`                     | b                                                      | `( v -- )`                                           | library initialization only                                                          |
| `Declare`                           | n                                                      | `( -- )`                                             | no-op; the top n slots become declared locals (records `declare` events)             |
| `GetField` / `SetField`             | k (name)                                               | `( o -- v )` / `( o v -- )`                          | SPEC §7.9                                                                            |
| `GetIndex` / `SetIndex`             | —                                                      | `( o i -- v )` / `( o i v -- )`                      | SPEC §7.7                                                                            |
| `Add` `Sub` `Mul` `Div` `Mod` `Pow` | —                                                      | `( a b -- r )`                                       | SPEC §7.2                                                                            |
| `Neg` `Not`                         | —                                                      | `( a -- r )`                                         |                                                                                      |
| `Eq` `Ne` `Lt` `Le` `Gt` `Ge`       | —                                                      | `( a b -- bool )`                                    | SPEC §7.3                                                                            |
| `Range`                             | inclusive (0/1)                                        | `( a b -- range )`                                   |                                                                                      |
| `Jump`                              | target                                                 | `( -- )`                                             | terminator                                                                           |
| `JumpIfFalse`                       | target                                                 | `( c -- )`                                           | pops; jumps when falsy                                                               |
| `AndJump`                           | target                                                 | `( a -- a )` or `( a -- )`                           | falsy: jump keeping `a`; else pop `a`                                                |
| `OrJump`                            | target                                                 | same                                                 | truthy: jump keeping `a`; else pop `a`                                               |
| `Call`                              | argc                                                   | `( f a1…an -- r )`                                   | §6.3                                                                                 |
| `Return`                            | —                                                      | `( v -- )`                                           | terminator; §6.3                                                                     |
| `Closure`                           | k, then `isLocal, index` × `constants[k].upvalueCount` | `( -- closure )`                                     | push the closure **first**, then capture (a local function can capture its own slot) |
| `List`                              | n                                                      | `( v1…vn -- list )`                                  |                                                                                      |
| `ListAppend`                        | —                                                      | `( list v -- list )`                                 |                                                                                      |
| `ListExtend`                        | —                                                      | `( list it -- list )`                                | append every element of iterable `it` (R013)                                         |
| `Record`                            | n                                                      | `( k1 v1 … kn vn -- rec )`                           | keys are string constants                                                            |
| `RecordSet`                         | —                                                      | `( rec k v -- rec )`                                 |                                                                                      |
| `RecordMerge`                       | —                                                      | `( rec other -- rec )`                               | R024 when `other` is not a record                                                    |
| `Interp`                            | n                                                      | `( v1…vn -- string )`                                | concatenation of `show(vi)`                                                          |
| `IterInit`                          | —                                                      | `( it -- iter )`                                     | R013 when not iterable                                                               |
| `IterNext`                          | target                                                 | `( iter -- iter v )` or jump with `( iter -- iter )` | jump when exhausted                                                                  |
| `Destructure`                       | k (pattern)                                            | `( v -- b1…bm )`                                     | R014 on mismatch                                                                     |
| `MatchPattern`                      | k (pattern), target                                    | `( v -- v b1…bm )` or jump with `( v -- v )`         | bindings pushed only on success                                                      |
| `NoMatch`                           | —                                                      | —                                                    | terminator: raises R015 with the subject on top                                      |
| `Check`                             | k (`ContractConst`)                                    | `( v -- )`                                           | contracts (SPEC §7.16): falsy `v` raises R026 (`requires`) or R027 (`ensures`)       |

## 6. Runtime

### 6.1 Values (`runtime-types.ts`, `values.ts`)

- Shapes are defined in `runtime-types.ts`: `nil` → `null`, bools, numbers and strings are JS
  primitives; heap objects (`ListObj`, `RecordObj`, `ClosureObj`, `NativeObj`, `RangeObj`,
  `IteratorObj`, `CellObj`) carry a `type` tag and a numeric `id`.
- **Object ids** come from a counter in the VM state. The script closure is created by `createVM`
  with id 1 and no `alloc` event; the counter then continues at 2 for every allocation (lists,
  records, closures, ranges, iterators, cells). Builtins have negative ids `-(builtinIndex + 1)`.
- **Builtins display as builtins**: a native, or a closure with a negative id (a library function),
  shows as `<builtin NAME>`; tools see it as RefType `builtin` and never expand it. Closures created
  while library code runs have positive ids and follow SPEC §7.12.
- `values.ts` provides `typeName`, `articleType`, `isTruthy`, `equals` (SPEC §7.4), `show`/`repr`
  (SPEC §4.3), a bounded `preview(value, maxLength)` that stops building as soon as it has enough
  characters, range helpers (element count, k-th element, contains — SPEC §7.6), and iteration
  helpers. All are iterative (§2).

### 6.2 VM state

`stack`, `frames` (`{closure, ip, base, uid}`), `openCells` (sorted by stack index), `globals`
(insertion order = definition order), `time` (steps executed), `nextObjectId`, `nextFrameUid` (the
script frame is uid 1), the generator state (SPEC §10.3), `inputLine` (how many lines of the run's
input were read, SPEC §10.2), `allocated` (units charged against the
allocation budget, SPEC §10.5; it only grows), `scanned` (elements visited within single steps
without allocating, reported by natives through `NativeContext.scan` and by `==` on containers; it
only grows), `status`, `error`, and the task state of §6.11 (`tasks`, `current`, the scheduler's
generator and next preemption). `VM.work` is `time + allocated + scanned`: the cost of replaying the
run so far, which the recorder's snapshot cadence measures distances in (§7.1.4). Besides the
record, the machine keeps the write-barrier state of §6.8 (base snapshot, change log).

`createVM(program, { builtins, libraryProtos, seed, schedule, input })` (exported from `vm.ts`) returns a `VM`
(`runtime-types.ts`). The VM receives the builtins and library protos from `library.ts` via
`index.ts`; it never builds them itself. `protoById(id)` looks up library protos below
`program.firstProtoId` and program protos from it.

- `step()` executes exactly step `time`; on success `time` increases by 1. On a runtime error,
  `status` becomes `'error'`, `error` is set and `time` does not change.
- `runUntil(t)` steps while `status === 'running'` and `time < t` (step `t` itself does not run).
- **Hooks are pure observers**: the state after `k` steps is identical with hooks on or off
  (natives allocate through the same context helpers either way).

### 6.3 Calls and returns

- `Call argc`: callee at `stack[top − argc]`.
  - native: check arity (R005), run the native atomically within the same step, replace callee and
    arguments with the result. A task native that blocked the running task leaves them in place
    and the step ends with a task switch (§6.11).
  - closure: check arity (R005), then call depth (R016: fail when `frames.length − 1 >= 10000`,
    i.e. the top-level frame does not count) **before** mutating anything; push a frame
    `{base = top − argc, ip = 0, uid = nextFrameUid++}`; record a `declare` event for each parameter
    slot `1..arity` of the new frame.
  - anything else: R004.
- `Return`: pop the result, close cells for slots `>= base`, drop the frame's region, push the
  result. When the script frame returns, the run is `finished` with an empty stack and no frames;
  when a spawned task's first frame returns, that task is done (§6.11).

### 6.4 Natives (`natives.ts`)

`createNatives(): Value[]` in `NATIVE_NAMES` order (functions as `NativeObj`; `PI`, `INF` as
numbers), implementing SPEC §9.1–9.2 exactly. A native receives `(ctx: NativeContext, args)`; the
context (`runtime-types.ts`) offers output, allocation helpers that assign ids and record `alloc`
events, mutation helpers that perform list/record changes and record their events (§6.7), the
generator, the run's input, the current time, `scan(units)` (elements visited without allocating: a sort reports
`n·⌈log2 n⌉` comparisons, `index_of`, `contains` and `min`/`max` the items they visited, string
searches one unit per 16 code units), and `fail(code, message, hint?)`. Natives never call back into user
code and check SPEC §10.5 size limits before building results.

### 6.5 Pattern matching

The VM matches a `PatternDesc` against a value per SPEC §6. A rest binding allocates a new list.
On success it pushes the bindings in order; `Destructure` raises R014 on failure, `MatchPattern`
jumps.

### 6.6 Errors

The VM builds a `RuntimeErrorInfo` at the moment of failure: code, message, hint, the span per SPEC
§10.4, and the stack innermost-first. If the failing instruction belongs to library code, the span is
that of the `Call` instruction in the nearest user frame. After an error the VM state may be
inconsistent; consumers never read it (the recorder rebuilds time `N` by replay).

`Check` (opcode 57) is executed in `vm-exec-other.ts` through `vm-contracts.ts`, outside the hot
dispatch switch. An R026 hint reads the arguments from the parameter slots (parameters are
immutable, so they still hold them); an R027 hint reads the returned value, which sits just below
the clause's value (it is the `result` local).

### 6.7 Hooks (recording events)

`vm.hooks` is `null` during replay and a `VMHooks` object while recording. Event times are always
the index of the executing step.

- `output(time, text)` for `print`.
- `write(time, kind, target, value)` with `kind` ∈ `'declare' | 'write'`:
  - `declare`: `Declare` (locals of the current frame), call parameters (the new frame's slots),
    `DefineGlobal` (`{kind: 'global'}`);
  - `write`: `SetLocal`, `SetGlobal`, `SetUpvalue` (an **open** cell is reported as the owning
    frame's `local` slot, a closed cell as `{kind: 'cell'}`), `SetField` and `RecordSet` (field),
    `RecordMerge` (one field write per copied key, in order), `SetIndex` on a list (element target
    with the **normalized** non-negative index) or a record (field).
- `listOp(time, listId, op, index, count, value)` for every change of a list's shape: `push` and
  `ListAppend` → `append` (index = old length, value = the item); `ListExtend` → `extend` (index =
  first new index, count, value = the iterable); `insert` → `insert` (normalized index, the item);
  `remove` → `remove` (normalized index, the removed item); `pop` → `pop` (index = new length, the
  removed item). Index/element writes of the same list are separate `write` events.
- `fieldDelete(time, recordId, key)` when `delete` removes an existing key.
- `alloc(time, object)` for every allocation (except the script closure).
- `cellClosed(time, cellId, ownerFrameUid, slot)` when an open cell is closed.

### 6.8 Snapshots

A snapshot captures the **whole** VM record: stack, frames, open cells, globals, `time`,
`nextObjectId`, `nextFrameUid`, generator state, `allocated`, `scanned`, status, error, plus all
mutable heap objects reachable from them (lists, records, closures with their cells, cells, iterators
with their position and key snapshot), preserving object identity and ids. Strings, numbers, ranges,
natives, library closures and `FunctionProto`s are shared, never copied. Tool-side bookkeeping is
keyed only on numeric ids and uids, never on JS object identity, because `restore` creates fresh
objects or refills reused ones (a delta restore, below).

**Structural sharing** (`vm-snapshot*.ts`, `pvec.ts`). Inside a snapshot every mutable object is a
frozen copy (`vm-snapshot-frozen.ts`) that refers to other mutable objects by id (`Ref`), never by
pointer, held in a persistent object table indexed by id: a 32-way radix tree with path copying
(`PVec`), whose nodes record the serial of the snapshot that created them. Lists of more than 32
items and records of more than 16 entries keep their contents in persistent vectors too. Consecutive
snapshots share every copy and every node that did not change, so taking one costs and retains
O(changes), not O(heap):

- **Write barrier.** The machine keeps a _base_ (the snapshot it last took or restored) and logs every
  in-place change of an object that existed then (`id < base.nextObjectId`) as `(object, detail)`:
  `SetField`, `SetIndex`, `RecordSet`, `RecordMerge`, `ListAppend`, `ListExtend`, `SetUpvalue` on a
  closed cell, closing a cell, `IterNext`, and the context's mutation helpers that natives use
  (append, insert, remove, pop, delete). A tool that edits the state directly (a what-if edit, §7.5)
  calls `VM.noteEdit(object)`. Without a base the threshold is 0, so the barrier is one comparison
  that never passes: `run()` and VMs that never snapshot pay nothing else.
- **Taking** (`vm-snapshot-freeze.ts`): changed objects get new copies (large lists and records copy
  only the changed leaves and the path to them; a deleted key or a list that crossed the 32-item line
  is copied whole); then a walk from the roots and from the changed parts, descending only into
  objects created since the base, copies every new object that is still reachable (an unchanged old
  object still holds exactly the references it held then). Roots (stack, frames, open cells,
  globals, and every task's stack, frames, open cells, wait and result, §6.11) are copied in full;
  `forEachRoot` (`vm-snapshot-frozen.ts`) lists them for compaction marking, and freezing and
  thawing cover the same ones. The result becomes the new base.
- **Every snapshot is complete on its own**: dropping any of them (thinning) never invalidates
  another. `restore(s)` rebuilds live objects from the roots through the table
  (`vm-snapshot-thaw.ts`, a work list, any nesting), can be repeated any number of times, and makes
  `s` the base. `restore()` accepts only snapshots taken from the same `Program` object.
- **Delta restores** (`vm-snapshot-delta.ts`): a machine positioned by a restore keeps its live
  objects by id; each matches its copy in the base unless the change log names it. Restoring another
  snapshot of the same line then refills in place only the objects that may differ: those in the
  change log and those whose copies differ between the two tables (`PVec.diff` descends only into
  nodes the two trees do not share). A big list is patched at the indices that may differ (logged
  element writes, changed tails, differing slots) while they are few. Every other live object is
  reused, so references between live objects stay valid; the roots are rebuilt. Taking a snapshot
  or dropping the change log ends this (the next restore is a full one). The seeker's replay VM
  (§7.1.5) is the beneficiary: stepping backwards usually restores the snapshot it already stands
  on, so only what the replay changed is rebuilt. Its VM was already valid only until the next seek.
- **Garbage**: objects that became unreachable stay in the table until a compacting snapshot keeps
  only the reachable ones (reusing their copies), when the table holds more than twice its values
  after the last compaction plus 65,536. A change log longer than twice the table's values (at least
  131,072 pairs) is dropped and the next snapshot is a full one that starts a new _line_.
- **Sizes**: `VMSnapshot.size` is the values this snapshot copied (roots, object copies or their
  changed nodes, table slots); `restoreSize` is what a restore rebuilds at most (roots plus every
  value in the table); `retainedSince(earlier)` is the values it holds that `earlier`, an ancestor
  in the same line, does not share. The recorder uses all three (§7.1.4).

All walks are iterative; the radix tree is at most 7 levels deep.

### 6.9 Library (`prelude.ts`, `library.ts`)

`prelude.ts` exports `PRELUDE_SOURCE`: exactly SPEC Appendix A (a test compares them). `getLibrary()`
(lazy singleton, `Library` in `runtime-types.ts`) compiles it with `mode: 'library'`,
`firstProtoId: 0` (library protos have `debug.library = true`, `source: 'prelude'`), runs it once in
a VM whose builtins array holds the natives (library slots `nil`), collects the closures stored by
`DefineBuiltin`, renumbers their ids to `-(index + 1)`, and returns `{ source, builtins, protos }`.
In library mode, references to library names resolve to `GetBuiltin`, and anything other than
top-level `fn` declarations is an internal error. A prelude compile or run failure throws
`InternalError` with the details.

### 6.10 Implementation notes

Decisions made while building the runtime, recorded here so tools can rely on them:

- `DefineBuiltin` writes into the very array passed as `VMOptions.builtins`; `library.ts` reads the
  library closures back from that array.
- `run()` attaches hooks whose callbacks other than `output` do nothing; it drops output events
  with `time >= N` so its output matches a recording's.
- `ListExtend` and spreads that add no elements record no `listOp` event.
- `restore()` accepts only snapshots taken from the same `Program` object (a fresh VM resuming a
  recording must be created from that object).
- `GlobalInfo.declSpan` is the span of the global's binding name, not of the whole statement.
- `Recording.continue` already requires user code, so `NavOptions.justMyCode` does not change it.
- `allocationTime` is null for the script closure (id 1) and for objects allocated in a failing
  step. `recordAsync` reports `onProgress` one last time with the final `N`.
- **Fused dispatch** (`vm-exec.ts`): when the budget of `runUntil` covers two instructions, a few
  handlers run the next one too if it forms a hot pair: `GetLocal` + `GetLocal`/`Const`/`GetField`,
  `Const` + `Add`/`Sub`, a comparison + `JumpIfFalse`, `SetLocal` + `Jump`. Bytecode and step counts
  are unchanged: each instruction still counts one step, a pair never straddles the limit (`step()`
  never fuses), and before a second instruction that can fail, `time` and the error position move to
  it, so its error reports exactly as unfused. Pairs were picked with `scripts/opcode-pairs.ts`
  (dynamic pair frequencies over `tests/lang` and `examples/`). Inline caches for `GetField` do not
  apply: records are `Map`s without shapes, and `Map.get` on an interned key is already one hashed
  lookup; fusing the `GetLocal` before it gave the gain instead.
- Measured on the reference machine (`node --expose-gc --import tsx scripts/bench-vm.ts`, before ->
  after the 0.4 work on snapshots and dispatch): a 5,000,000-instruction counting loop runs in
  24 -> 17 ms; `run()` of local-variable loops is 5-13 % faster, of a field-heavy loop 8 %. A
  1.05 M-step loop records in about 60 ms with 0.1 ms seeks (unchanged). A 50,000-item list mutated
  in place (2.85 M steps) retains 46 snapshots in 670,000 values where full copies kept 32 snapshots
  in 750,000, with about 2 ms seeks; recording it costs 5-15 % more (the write barrier's log). A
  50,000-field record used as a dictionary: 85 snapshots in 720,000 values (was 35 in 680,000), 6 ms
  seeks. Heavy natives (sorts, slices and scans of a 100,000-item list): the slowest single step back
  went from 900 ms to 21-40 ms, because the cadence counts their work. Heap-heavy programs (60,000
  records) seek in about 7 ms at random (was 14 ms), and scrubbing backwards through them costs about
  2 ms per position instead of 13.5 ms (delta restores); for the mutated 50,000-item list 0.4 ms
  instead of 0.9 ms. The 50,000-field record gains nothing yet: records are refilled whole.

### 6.11 Tasks and channels (`vm-tasks.ts`, `natives-tasks.ts`, `vm-request.ts`)

Deterministic cooperative tasks (SPEC §10.6) on the one machine:

- **Records.** `MachineState.tasks` is null until the first `spawn` (or `current_task()`), so a
  program without tasks pays nothing. Then each `Task` (`runtime-types.ts`) holds an id (1 is the
  main script), a name, its own `stack`, `frames` and `openCells`, a status (`runnable`, `blocked`,
  `done`), its wait (`send`/`recv` on a channel, `join` on a task number), `since` (the step it
  blocked at; waiters are served in that order), its result and its handle. The machine's `stack`,
  `frames` and `openCells` are always the running task's arrays (`current`); a switch only
  reassigns those three fields, so the dispatch loop has no per-instruction task checks.
- **Values.** A `TaskObj` (`{type: 'task', id, task, name}`) is an immutable handle, shared by
  snapshots like a range; the task's state lives in its record. A `ChannelObj` (`{type:
'channel', id, capacity, items, closed}`) is mutable: every change of an existing channel goes
  through the write barrier (`noteObject`), and snapshots copy its buffer whole.
- **Cells across tasks.** An open cell aliases a slot of the stack of the task that created it, so a
  closure passed to another task must reach that stack: `CellObj.stack` is the owning task's stack
  array, and `GetUpvalue`/`SetUpvalue` (and tools, through `cellValue`) read `cell.stack`, never the
  running task's stack. A restore sets it again for every open cell (each is in its owner's
  `openCells`).
- **Natives never call user code.** They reach the machine through `NativeContext.tasks`
  (`TaskOps`, implemented by `MachineTasks`). `spawn` checks the function's arity (R005) and the
  unfinished-task limit (R030), allocates the handle, and builds the new task's first frame
  `{closure: f, ip: 0, base: 0}` with a stack `[f, ...args]`, recording `declare` events for its
  parameters at the spawn step. An operation that cannot complete calls `block(wait)`: R028 when no
  other task is runnable, else the running task is marked blocked and `MachineState.request` is set.
- **Requests and switches.** `Request` (`vm-request.ts`): `block`, `yield`, `done` (a spawned task
  returned) and `reslice`. After a native call that set one, the dispatch loop ends its slice (a
  blocked call's frame keeps the `Call`'s ip); `execute` then settles it (`settleRequest` chooses the
  next task) before returning, so every switch happens at the end of a step and the state at each
  time already shows the task that runs next, whether the time was reached by `step()`, by
  `runUntil` or by a seek (§7.1.5). `execute` runs the loop in slices bounded by the limit and by
  `preemptAt`; when the time reaches `preemptAt` it preempts. The first spawn under the random policy
  draws the first preemption mid-slice, hence `reslice`. Fused pairs (§6.10) never straddle a slice
  limit, so they keep working across switches.
- **Completion by the partner.** A blocked task's top frame stands on its `Call` with callee and
  arguments on its stack. The task that unblocks it (a sender for a waiting receiver, a receiver for
  a waiting sender, a finishing task for its joiners) completes the call for it: it replaces callee
  and arguments with the result and advances that frame's ip past the `Call` (`completeCall`).
  So each blocking call costs one step and completes once. Only senders waiting on a channel that
  gets closed are woken to retry their `Call` (which then raises R029). A sender's value is read from
  the top of its stack.
- **Scheduler.** Round-robin takes the next runnable task in id order after the running one;
  random draws from the other runnable tasks with `nextScheduleRandom` (mulberry32 over
  `schedState`, separate from the program's `rngState`) and sets `preemptAt = boundary + 1 +
floor(r · quantum)` after every switch decision. `policy` and `quantum` are VM options
  (`VMOptions.schedule`), constant per VM; `schedState` and `preemptAt` are part of the state and of
  snapshots (`MachineScalars`). Every VM that replays a run (seeker, extension, fork) gets the
  recording's schedule (`RecordingCore.taskSchedule`).
- **Ends.** When the main task's frame returns the run is finished; the outcome lists unfinished
  tasks (`Outcome.unfinishedTasks`, `tasks-info.ts`). When a spawned task's frame returns, the task
  is done, its joiners are completed with the result, and the loop switches; if then no task is
  runnable, R028 is raised at that return with the frame pushed back so the error reports there.
  Deadlock hints (`deadlockHint`) list the blocking task first (`here`), then every other waiting
  task with the line of the call it waits on in its innermost user frame.
- **Snapshots.** `FrozenRoots.tasks` holds a `FrozenTask` per task (the running task's arrays are the
  roots' own `stack`, `frames`, `openCells`, so its entry leaves them empty), and `current` its
  index; `FrozenChannel` is a table object. The three root walks cover every task (§6.8). A restore
  rebuilds the task list, `current`, the unfinished count and the cells' stacks, and clears any
  request.
- **Limits.** R016 counts each task's frames (`frames` is the running task's). At most 10,000
  unfinished tasks (R030). Allocation, memory and steps are machine-wide.

## 7. Time travel

### 7.1 Recorder (`recorder*.ts`) — implements `Recording` (`api-types.ts`)

`record(program, runtime, options)` and `recordAsync(program, runtime, options)`, where
`runtime = { createVM, builtins, libraryProtos }` (index.ts supplies it):

1. Create a VM with recording hooks. For each step `t`: append the location of the instruction
   about to execute (proto id, ip, depth = frames − 1) to the trace, take a snapshot when the cadence
   says so, then `vm.step()`.
2. **Stopping.** The run ends when the VM finishes or errors, when `t == maxSteps` (outcome
   `step-limit`), or when the signal aborts (outcome `aborted`). Finished and error take precedence
   over the limit. On error at step `k`, `N = k`; events, allocations and output emitted during the
   failing step are discarded, so every event has `time < N`.
3. **Location at N** is stored for `error`, `step-limit` and `aborted` (the failing or paused
   instruction); for `finished` it is null.
4. **Snapshot cadence** (cost-aware, measured in work): snapshot at time 0; after a snapshot taken
   when the VM had done `w` work (`VM.work`, §6.2: steps plus the elements single steps allocated or
   visited) that copied `c` values and costs `r` to restore (`size`, `restoreSize`, §6.8), the next
   is taken before the first step at which the work reaches the first multiple of `interval` at or
   after `w + max(interval, 4c, 2r)`. So copying costs at most a quarter of the run, the replay
   between two snapshots costs at most about twice a restore plus one step, and a step that sorts or
   scans a huge list brings the next snapshot forward (step-based spacing let a single step back
   replay seconds of such natives). Start with `interval = 256`. When the number of snapshots
   exceeds `snapshotBudget` (default 512) or the retained values exceed 8,000,000, drop every other
   snapshot (keeping time 0 and pinned fork snapshots) and double `interval`. Retained values count a
   value shared by several snapshots once: the sum over retained snapshots of `retainedSince` the
   previous retained one (`SnapshotSchedule.retainedValues`). For `step-limit` and `aborted`, also
   snapshot at `N` (for `extend`).
5. **Seek** `stateAt(t)`: restore the latest snapshot `<= t` and replay with `vm.runUntil(t)`
   (hooks off). Keep the VM positioned at the last seek so a forward seek within reach runs on
   without restoring, and a backward one restores by delta (§6.8). The state at `N` for an error is rebuilt this way (never read from the failed
   VM). Cache recently built `StateView`s (small LRU).
6. **Storage** is columnar (typed arrays that grow by doubling) for the per-step trace and for
   events; object-per-step storage is not acceptable. Budget: recording 1,000,000 steps of a typical
   program takes under 2 s and stays under ~150 MB; a seek averages under 5 ms.
7. **Async**: `recordAsync` works in slices of `sliceMs` (default 8 ms), yielding through a
   `MessageChannel` macrotask when available (else `setTimeout(0)`), reporting `onProgress(time)`,
   and ending with outcome `aborted` when `signal.aborted` becomes true. The clock is read every
   `interval` steps, and the interval adapts (`SlicePacer`, `recorder-async.ts`): it starts at 1,
   doubles while batches of steps finish quickly, and drops eightfold when a batch was slow, staying
   between 1 and 64. Cheap loops therefore check rarely (a clock read per 64 steps costs about 1 %),
   while a loop of slow natives (a scan of a huge list) soon ends its slices within about one step
   of the deadline; the cap bounds the first slow batch after a cheap stretch, so the page and Stop
   stay responsive. A single native step still runs to completion.
8. **Extend**: `extend(extraSteps)` / `extendAsync(extraSteps, options)` apply only to `step-limit`
   and `aborted` recordings (otherwise `InternalError`). They resume from the snapshot at `N` in a
   fresh hooked VM and return a new `Recording` of length `<= N + extraSteps` whose outcome's
   `maxSteps` is the previous limit plus `extraSteps`. The receiver stays unchanged and valid
   (shared buffers are only appended beyond `N`; the snapshot list is copied before thinning).
   Repeated calls return independent, identical continuations.
9. **Arguments**: every method that takes a time requires an integer in `[0, N]` and throws
   `InternalError` otherwise (the studio clamps first).
10. **Tasks** (SPEC §10.6): the depth column holds the depth in the running task, and a fourth
    column, the running task's id (`StepColumns.taskIds`), is created at the first step that runs
    with tasks (filled with 1 for the steps before), so programs without tasks store and pay
    nothing. `taskSeries()` returns it (null without tasks), `taskAt(t)` reads it (at N: the task
    that failed or would run next, 1 when finished). A what-if fork copies the column only when its
    shared past ran another task, so a fork that never spawns has none either; `hasTasks` keeps an
    extension's shared columns from changing what the original recording reports. Every switch
    between tasks is logged once (`StepColumns.switchTimes`/`switchStates`: the first step after
    it and whether the task left runnable, blocked or done; a second continuation over logged
    times adds nothing); `taskSwitches()` lists them with the tasks before and after.
11. **Input** (SPEC §10.2): `options.input` is the text the program reads. Like the seed it belongs
    to the run's description, not to its events: `RecordingCore.input` is handed to every VM that
    replays, extends or forks the run, the place reached in it is a scalar of each snapshot, and
    everything that records a run again elsewhere (trace files §7.15, moment links and the analysis
    worker §11.7, repairs §7.12, contract inference §7.17) carries it along.

### 7.2 Navigator (`navigator*.ts`)

Let `S(t)` = the instruction at `t` is a stmtStart, `U(t)` = it is user code (`source: 'main'`),
`D(t)` = depth, `L(t)` = the line of the instruction's **statement span** start (`Location.stmtLine`).
Candidate times range over `0..N−1`; `N` (forward) and `0` (backward) are only fallback results.
`D(N)` is the depth of `locationAt(N)` when it exists, else 0. With **just-my-code** (JMC) on, add
`U(t')` to every predicate.

| operation | forward result (else `N`)                                                 | backward result (else `0`)                                                |
| --------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| step into | min `t' > t`: `S(t')`                                                     | max `t' < t`: `S(t')`                                                     |
| step over | min `t' > t`: `S(t') ∧ D(t') <= D(t) ∧ min{D(u) : t <= u <= t'} >= D(t')` | max `t' < t`: `S(t') ∧ D(t') <= D(t) ∧ min{D(u) : t' <= u <= t} >= D(t')` |
| step out  | min `t' > t`: `D(t') < D(t)`                                              | max `t' < t`: `D(t') < D(t)`                                              |
| continue  | min `t' > t`: `S(t') ∧ U(t') ∧ L(t') ∈ B`                                 | max `t' < t`: same                                                        |

- Step over is defined by **activation**: the running minimum makes a sibling call at the same depth
  (`sq(2) + sq(3)`) not count as the same frame.
- With JMC, if a step-over scan passes through a library step at depth `< D(t)` (the frame returned
  into library code, or — backward — was called by it) before finding a result, the result is the
  JMC step-into target from that point, so stepping over the end of a `map` callback lands on its
  next invocation.
- `lineHits(line)` lists every `t < N` with `S(t) ∧ U(t) ∧ L(t) = line`; `lineHitCounts()`
  aggregates them. Linear scans over typed arrays are fast enough; precompute where cheap.
- **Tasks.** Depths are per task, so step into, over and out only consider the steps of the task
  running at `t` (`T(t') = T(t)` joins every predicate), unless `NavOptions.allTasks` is set. When
  that task has no qualifying step, forwards goes to the step after its last step and backwards
  to the step before its first (when those lie beyond `t`), else `N` / `0`: stepping out of a
  task's function leaves the task where it ended. `continue` and line hits stop in any task.

### 7.3 Provenance (`provenance*.ts`)

Events (`declare`, `write`, `alloc`, list ops, field deletes, cell closes) are indexed per target.
`origin(target, before)` returns the latest relevant event with `time < before`:

- `local` / `global`: the latest `declare`/`write` on exactly that target.
- `field {objectId, key}`: the latest write or delete of that key, else the object's `alloc`.
- `element {objectId, index: i}`: walk the list's events backwards from `before`, translating the
  index: an element write at `i`, an `append`/`insert` at `i`, or an `extend` covering `i` → that
  event; an `insert` at `j < i` → `i := i − 1`; a `remove` at `j <= i` → `i := i + 1`; a `pop` →
  skip; the `alloc` → the `alloc`.
- `object {objectId}`: the latest event of any kind on that object, including its `alloc`.
- `cell {cellId}`: events on the cell, and — before its `cellClosed` time — events on the owning
  frame's local slot.

`history(target, at, window?)` returns the events of the **binding** live at `at`:

- `local`: the latest `declare` of `(frameUid, slot)` before `at` identifies the binding's
  declaration site (proto id, ip). The result is every event on that slot in each occupancy whose
  declare ran at the same site (so a loop variable's history spans iterations), plus, for a binding
  that was captured and later closed, its cell's events. Other declarations that reused the slot are
  excluded. A `cell` target resolves to the same set through its owner slot.
- other targets: their `origin` event sets (with the element-index translation).
- `window = {from, to, limit}` (defaults: whole run, 1000): events with `from <= time < to`; when more
  than `limit`, evenly spaced samples including the first and last, with `truncated = true` and the
  `total`.

### 7.4 Inspector (`inspector*.ts`)

Builds a `StateView` from the VM positioned at time `t`:

- `frames`: outermost first. Per frame: uid, display name, proto id, ip, library flag, source;
  `span` and `stmtSpan` of the instruction at `ip` (for callers, of the `Call` they wait on: the
  instruction just before `ip`); live non-hidden locals (§4.3.2, inside the frame's current stack
  region) in slot order with their `WriteTarget`s; the closure's captures (name, value, target per
  §6.7); and `temps`, the stack values above the highest live local.
- `globals`: defined user globals in definition order with kind and mutability from `Program.globals`.
- **Heap**: breadth-first from the roots in this order: globals in definition order, then frames
  outermost-first, each frame's whole stack region in slot order (locals, hidden locals, temps), then
  its closure's captures. Children are visited in `ObjectView` order (items, entry values, captures,
  iterator source). Each id is visited once; `heap` holds the first `heapLimit` (default 250)
  objects visited, and `heapTruncated` says whether more were reachable. Builtins are never
  expanded.
- `ObjectView` lists and records carry at most 100 items or entries plus the total `length`; the
  rest is fetched with `objectAt(t, id, {offset, limit})`, which returns `null` when the object is
  not reachable at `t`.
- `ValueView.preview` comes from the bounded `preview` (~48 characters).
- At `t == N`: frames are empty when finished; for errors, step limits and aborts, frames show the
  paused state, and `error` is set for errors.
- **Tasks** (SPEC §10.6): `frames` are the running task's (the one that executes step `t`); `tasks`
  (present once the program has tasks) lists every task in id order with status, wait, result
  (done tasks), `current`, and each frame's uid, name, proto, library flag, span and line (the call
  a caller or a blocked task waits on). The heap walk visits the running task's frames, then every
  other task's in id order, then finished tasks' results, so a result stays inspectable when no
  handle is kept.

### 7.5 What-if forks (`fork.ts`, `compare.ts`, `literal.ts`)

`Recording.fork(time, edit, options?)` and `forkAsync(…)` (sliced like `recordAsync`) answer "what
if this value had been different here?". `edit = { target, value }` writes a primitive (`nil`, a
boolean, a number or a string) to a defined global, a live visible local, a list element, an
existing record field or a cell, before the instruction at `time` executes. Invalid requests return
`{ ok: false, error: { code: 'time' | 'target' | 'value' | 'max-steps', … } }`; nothing throws for
user input.

1. **Shared past.** The fork copies the parent's trace, events, allocation times and output before
   `time` (never appending to the parent's buffers, which `extend` shares), keeps the parent's
   snapshots at or before `time`, and positions a fresh VM there by restore and replay.
2. **The edit** is applied to that VM and recorded as a `write` event at `time`, so history and
   origin show it like any other write.
3. **Seek barrier.** The edited state is snapshotted at `time` and pinned, so thinning keeps it.
   Every seek at or after `time` starts from it, and a VM positioned before `time` never runs on
   across it (that would replay the parent's unedited future).
4. **New future.** Recording continues from `time` with the parent's seed, schedule (§6.11) and
   step limit (or `options.maxSteps`). `recording.whatIf` holds the parent's length, the fork step, the edit, and
   every edit in the timeline: a fork of a fork keeps its parent's edits at or before its own step
   (later ones belonged to the future it replaced).

With tasks, an edit may target a local of any task's live frames (not only the running one's),
and an open cell's edit goes to the slot of its own task's stack (`fork-edit.ts`); stacks are
snapshot roots, so the edited state's snapshot holds it. The new future keeps the parent's schedule:
under the random policy the scheduler's generator and next preemption come from the restored state,
so the edit can change only what the program itself does after it.

`compareRecordings(a, b)` compares two runs of one program: the first step where they behave
differently (location, events or output; the what-if edit events themselves are skipped) and a
longest-common-subsequence diff of their output lines. `parseLiteralValue(text)` reads an edit value
as a user types it, through the lexer; `formatLiteral(value)` writes one that reads back unchanged.

### 7.6 Bug finder (`calls*.ts`, `call-*.ts`, `bug-finder.ts`)

Algorithmic debugging (Shapiro, 1982): the user judges recorded calls ("average([88, 83, 79])
returned 54: is that right?") and the finder narrows a wrong result down to the function whose own
code is wrong. It is built only on the public `Recording` API.

- **Call tree** (`callTree(recording)`): the root is the whole program. A call starts at a step whose
  depth exceeds the previous step's and ends at the last step at that depth; its children are the
  calls one level deeper inside it, in execution order. One pass over `depthSeries()` builds the
  shape on first use; details are built only for the calls asked about, and cached.
- **Call tree with tasks** (`calls-index-tasks.ts`): each task's steps are read as a depth series
  of their own, so a call's subtree only holds its own task's calls. Each spawned task's function
  call (the task's first step) is a child of the root, next to the main task's top-level calls in
  order of first steps; its `depth` counts one more than its frame depth, so depth 0 still means
  the root and `depth` is the depth in the tree. Calls are numbered in pre-order (no longer entry
  order), `callAt(t)` is the innermost call of the task running at `t`, and nodes carry `task` and
  `after`: the first time after the call in its own task (the caller's next step, or just after a
  task's final `Return`); `timeAfter(call)` is the time after a call for every consumer (details,
  effects, assertions, diffs, the studio), since `exit + 1` may belong to another task. A task's
  function call returns its task's result (`StateView.tasks`). Calls of a task still waiting when
  the run ended are `unfinished`; on an error, `raised` applies to the failing task's calls. Call
  effects only read events of steps their own task ran (`eventsBetween(…, task)`); the oracle's
  assertion scan follows the call's task; divide and query treats another task's calls as outside
  every call but the root.
- **Call details**: name, line span, the arguments (the callee's parameter locals at its first step)
  and the result: the caller's top operand temp (`FrameView.temps`) just after the return. The
  outcome is `returned`, `raised` (the run's error is inside the call) or `unfinished` (cut off by
  the step limit). Values read as the studio shows them; memo keys render them in full
  (`call-values.ts`) and give up on what cannot be compared safely (cycles, iterators, very deep or
  very long values), so two different calls never share an answer.
- **Just-my-code** never asks about library calls, but lifts the calls they make (the function given
  to `map`) to the nearest user call.
- **Finder** (`startFinder`, `question`, `answer`, `undo`, `verdict`; immutable states): the suspect
  is known (or assumed) wrong; its children are asked in execution order; the first judged wrong
  becomes the suspect; when none is left, the suspect is the verdict: `certain`, or `likely` when an
  answer on the way was "not sure". Answers are remembered by call key, so identical calls (common
  in recursion) are asked about once.

- **Side effects.** Functions are closures that can assign globals and captured variables and
  change lists and records in place, so a question also says what the call changed outside itself
  (`call-effects.ts`, read from the event log between the call's first and last step): a write
  counts when its target existed before the call began. Objects reachable from the arguments are
  left to the argument texts ("xs became [5, 1]"). Effects are part of the memo key; a call with
  more than 20,000 events has no key.
- **Divide and query** (`strategy: 'divide'`; Shapiro 1982, Hirunkitti 1993): instead of asking the
  suspect's children in order, every call still under suspicion is weighed by the number of such
  calls below it (`CallTree.size`), and the question is the call on the heavy path whose weight is
  closest to half of the suspect's. "Wrong" makes it the suspect; "right" and "not sure" clear its
  subtree. `remaining(state)` counts the calls still under suspicion. The CLI and the studio start
  interviews this way; `top-down` remains available.
- **The contract oracle** (`oracle.ts`, `oracle-syntax.ts`): `contractOracle(recording, tree)`
  returns a `CallOracle`, `(call) => AutoAnswer | null` with `AutoAnswer = { answer: 'right' |
'wrong', reason, line }`, that answers from what the program states about itself (SPEC §7.16) and
  what the run proved. `autoAnswer(state, oracle)` applies its answers, one finder step each (with
  both strategies, `remaining` and memo keys as for human answers), until the open question has no
  automatic answer; each `Judgment` keeps its `auto` evidence, and `answeredAutomatically` counts
  them. `undo` of an automatic answer also declines it (`FinderState.declined`): `autoAnswer` then
  leaves that question to the user. `repairExamples` uses automatic answers like human ones.
  Sources, in order:
  1. **The run's failure.** R027 at call C: C is wrong ("its postcondition on line 3 failed").
     R026 at C's entry: C is right ("its caller is to blame") and its caller is wrong. R018 at an
     `assert(F(args) == EXPECTED)`: the call of F made there is wrong. Every call around the failure
     (it did not return) is wrong.
  2. **Assertions as examples.** An `assert` whose condition is `F(args) == EXPECTED` (either side,
     also with a pipe; neither EXPECTED nor the arguments may mention F, since
     `assert(f(2) == f(1) + 1)` passes for many wrong `f`) judges the call of F made while
     evaluating it: right when the assertion passed, wrong when it failed. The verdict also applies to every call with the same inputs and
     result anywhere in the run (`resultKey` in `call-details.ts`: function, context, arguments at
     entry and outcome, effects ignored), found by one walk of the call tree with an explicit stack.
  3. **Pinning postconditions.** A function whose `ensures` clauses contain a top-level conjunct
     `result == EXPR` (either side, EXPR not mentioning `result`) pins its result down: each of its calls that returned is right
     (the clause held). Other postconditions only ever produce "wrong", through 1.
  4. Otherwise null: a person (or, later, a model) answers.

  A "right" answer only vouches for a result, so it is never given for a call that changed anything
  outside itself (a person judges effects), nor for one that ran too many events for all of its
  changes to be read (`CallDetails.effectsTruncated`); a wrong result is wrong whatever else the
  call did.
  Syntax is matched by spans: the oracle parses the program's source once and finds call sites
  through `Recording.locationAt(call.entry - 1)`.

- **Answers as assertions** (`answer-assertions.ts`): `answerAssertions(tree, state)` writes every
  call a person judged right (not automatic, not remembered) as `assert(f(args) == result)` in
  Hindsight source, when it can be replayed anywhere: `f` is declared at the top level and
  captures nothing, neither its code nor the functions created in it nor any top-level function
  they name (followed transitively) prints, uses the generator (`random`, `random_int`, `seed`),
  reads the input (`input`, `input_lines`)
  or reads a global other than a top-level `fn` (a global variable may not exist yet where the
  assertions go, or hold another value), the call changed nothing outside itself (and its changes
  could all be read), and the arguments and result are plain data (numbers, strings,
  booleans, `nil`, lists and records of those; at most 8 levels, 50 elements and 200 characters).
  `insertAssertions(source, texts)` adds them after the last top-level function declaration. On
  the next run each is an example for the oracle (source 2), so the interview learns from itself.

### 7.7 Events by time (`events.ts`)

`eventsBetween(recording, from, to, limit?, task?)` returns the events with `from <= time < to` in
time order (the first `limit`, default 10,000, with the total); with `task`, only those of steps
that task ran. `Recording.history` answers "what
happened to this target"; this answers "what happened during these steps".

### 7.8 Dynamic dependence and slices (`dependence*.ts`, `slice.ts`)

The event log records writes. `dependenceOf(recording)` adds reads: it replays the run once beside
a shadow that remembers, for every stack slot, variable, record field and list element, the step
that produced what it holds, and stores for every step the earlier steps it depends on (columnar;
built on first use; null above 4,000,000 steps).

- **Data**: the producers of the operands a step consumed and of the variables, fields or elements
  it read. A native reads its arguments' contents; a `for` reads the element it binds and the
  list's shape; list elements follow inserts, removes and pops.
- **Control**: the latest branch decision of its own call that decided whether the step ran, else
  the call that began its frame. Which branch controls which instruction is read off the emission
  recipes (`dependence-control.ts`): the code a branch falls into, the `else` part, the loop
  condition of the next iteration, and whatever an early `return`, `break` or `continue` skips.
- **Precision**: values pass through `Dup`, block ends and call arguments without a node of their
  own; a read of a whole object looks two levels deep and at up to 64 parts per level; a what-if
  edit has no cause.

`backwardSlice(recording, steps)` follows the edges backwards and returns the marked steps and the
source lines they ran on; `errorSlice` slices the instruction a failed run stopped on (for R026 and
R027 the `Check`, which depends on its clause's value, so the slice holds what the clause read);
`upstreamWrites` lists the declarations and writes performed by steps of a slice, with names.

**Tasks.** The shadow follows one call stack and does not see values handed over by channels or
completed blocking calls, so `dependenceOf` returns null for recordings with tasks rather than
wrong edges; `sliceProblem(recording)` gives the reason a slice is missing (`SLICE_TASKS_PROBLEM`
or `SLICE_LENGTH_PROBLEM`), and the CLI, MCP tools and studio show it.

### 7.9 The query language (`query.ts`, `query-eval.ts`)

`queryRecording(recording, text, { limit })` jumps to moments by what was true then:

| query                      | result                                                             |
| -------------------------- | ------------------------------------------------------------------ |
| `when EXPR` (or `EXPR`)    | the stretches of steps during which the condition held             |
| `changed(PATH)`            | every write to a variable, field or element (`xs`, `o.f`, `xs[0]`) |
| `calls(NAME) [where EXPR]` | the calls of a function, filtered by arguments and result (`ret`)  |

Expressions are Hindsight expressions parsed by the real parser and restricted to literals, names,
arithmetic, comparisons, `and`/`or`/`not`, fields, elements and the functions `len`, `type`, `abs`,
`has`, `contains`; `x.len` is `len(x)`. Names resolve in the innermost frame (locals, captured
variables, globals), then to `depth`, `step`, `line`, `function`. Conditions are checked at
statement starts in user code, by one replay with a raw VM (no state views). An expression with no
value at a moment (a name out of scope) neither starts nor ends a stretch on its own: the stretch
continues if the condition holds again and ends at that moment if not. `changed` follows objects by
id, so a record is found whatever it is called where it is written. `calls` judges a call just
before its `Return` runs (parameters as they are then, `ret` the value on top of the stack); a call
that did not return has no `ret`. With tasks, the state at a step is the running task's, so
conditions read that task's frames and `calls` judges every call in its own task (the call tree,
§7.6).

### 7.10 Negative provenance (`why-not.ts`)

`whyNot(recording, line)` explains why a line did not run. The line's statement is located in the
syntax tree together with its guards (the `if`, loop, `match` arm and function around it). From the
innermost outwards, the first guard whose condition was evaluated while its branch never ran is the
explanation: the step just after the condition's last evaluation is the decision, its value is read
from the replay stack, and the variables it mentions are explained with `origin` ("total was 75,
set at step 810"). Other results: the function was never called (explained through its first call
site that did not run), the block was entered but always left early or the run ended first
(`cut-short`), the line did run, or the line holds no code. Call sites are found by name in the
source text, so shadowing is not resolved. Contracts: a line in a function whose precondition
failed at its entry is `cut-short` ("average was called, but at step 90 the precondition
`len(xs) > 0` of average (line 2) failed (the caller passed xs = []), so its body never ran"); a run
cut short by R026/R027 names the failed clause; a contract clause's own line is located like a
body line. With tasks, the decision is the next step of the guard's own task at its depth.

### 7.11 The inverse what-if (`inverse.ts`)

`solveInverse(recording, goal)` runs a what-if backwards: given a goal (`{kind: 'output', index,
text}` or `{kind: 'no-error'}`) it finds an earlier value that reaches it. Candidates are the
`let`/`var` declarations and parameters in the goal's backward slice that held a number or a
boolean (the latest value per site; a variable that merely holds the printed number is skipped).
Each is searched alone: a probe tells whether the output moves, the secant method homes in, and
bisection takes over once two values bracket the goal; whole numbers stay whole, and a fractional
solution is replaced by the roundest value that still works. Goals with nothing to measure (a
crash, a text) are probed with nearby values. The search is a generator of fork requests
(`inverseSearch`) with a sync driver and an async one (`solveInverseAsync`, sliced forks, abort
signal); it stops at 300 forks, 24 candidates or 3 solutions. Programs with tasks have no slices
(§7.8), so the search refuses them with a `problem`.

### 7.12 Repair previews (`repair.ts`)

`repairSearch(recording, request)` tries one-token changes inside one function: binary and
assignment operators, `and`/`or`, number and boolean literals, range ends. Each mutant is compiled
and recorded from the start (a snapshot belongs to its program) under a step limit of four times
the original run, then checked: with `{kind: 'examples'}` every call judged right must do the same
again and every call judged wrong must be made again and return something else
(`repairExamples(tree, finderState)` turns an interview into examples); with `{kind: 'crash'}` the
run must finish, and the function changed is `crashCulprit(recording)`: the innermost frame of the
program's own code at the error, or for a failed precondition (R026, which blames the caller,
SPEC §7.16) the next one out, possibly the top-level code. Contract clauses are never mutated. A passing mutant is a preview, not a proof: it reports what the wrong calls return
now so the intended fix can be told from one that is merely different. Mutants run under the
original's seed and task schedule (SPEC §10.6).

### 7.13 Sweeps and heap differences (`sweep.ts`, `heap-diff.ts`)

`parseSweepValues` reads `1..20` (both ends included, also written `1..=20`), `0..100 step 10` or a
comma list of literals, at most 64 values; `sweep`/`sweepAsync` fork the run once per value at one
step and report each run with its comparison and deepest call depth (forks keep the task
schedule). `diffHeaps(a, b)` lists the
references (from variables into the heap and between objects) that only one of two states has.

### 7.14 Differential execution (`run-diff*.ts`, `run-input.ts`)

`diffRuns(a, b, options)` compares two recordings, of one program or of two versions of it, by what
they did. **Alignment** (`run-diff-align.ts`) starts with the two roots as a matched pair and lines
up each matched pair's user-code children (just-my-code) with a longest common subsequence keyed on
the function name; when a name repeats (recursion, a loop of calls), the pairing is chosen by the
calls' argument texts and then their call-site lines, read from the event log and the trace without
state seeks. Children left over between two matches are paired as a **rename** when one function
exists only in the first program and the other only in the second, consistently across the diff.
Long child lists are trimmed at their common ends and aligned greedily (with a bounded lookahead)
beyond 250,000 cells per pair or 20,000,000 per diff. The pairs are visited breadth first with an
explicit queue, so the top of the tree is aligned first and depth never reaches the JavaScript
stack.

**Comparison** (`run-diff-compare.ts`) uses signatures built from the same value texts as the bug
finder's memo keys (`call-values.ts`) with function ids left out, since proto ids differ between two
versions: a call's _inputs_ are its arguments and the captured variables and globals it reads; its
_behavior_ is its outcome, result, error, what it did to its arguments, its side effects
(`call-effects.ts`) and the output printed while it ran. Matched pairs are compared children of
changed pairs first, so origins are found early in large runs.

The report: both runs' steps, outcome, output count and calls; whether the outcomes agree; the
output diff (`compare.ts`'s LCS differ); the top-most calls only one run made (`onlyA`, `onlyB`,
each with its subtree size); the renames; the matched calls that behaved differently or made
different calls (`changed`, with the aspects and whether their inputs changed too); and the
**origins**: matched calls given the same inputs that behaved differently while every call they
made either behaved the same or was given different inputs by them. An origin is where a change
starts in a function's own code, found the way the bug finder would find it (§7.6) with the second
run as the oracle instead of questions; identical origins (common in recursion) are grouped with a
count, and `passesChanges` marks an origin some of whose calls changed only because it gave them
other inputs (the top level after an input change). Work is bounded: at most `maxNodes` calls aligned (default 200,000) and `maxCompared` pairs
compared (default 5,000), each list cut to `limit` entries (default 50) with its total, and
`truncated` says which budget ran out. `same` holds when nothing differs.

**Inputs.** A program reads no input, so an input is a top-level `let`/`var` binding:
`withInput(source, name, literal)` replaces the binding's initializer text with a literal (a number,
string, `true`, `false`, `nil`, or a list or record of literals) and reports the declaration's line
and the old text. The result is an ordinary program, recorded and compared like any other version.
Replacing the text instead of forking the run after the declaration (§7.5) lets an input be a list
or a record, not just a primitive, and keeps step numbers meaningful within each run; the whole
initializer is replaced, so calls it made are not made with the new input.

**The equivalent moment** (`run-map.ts`). `mapMoment(a, b, t)` says where step `t` of run `a`
lands in run `b` (the studio keeps the pen's place with it after an edit, §11.3). The innermost
user call running at `t` and its user-call ancestors form a path; only the children along that path
are aligned, one level at a time, with the aligner above (`alignChildren`; child lists longer than
4,000 calls in both runs together are matched by name and rank among same-named siblings instead),
until a call has no partner. In the deepest matched pair, the anchor is `t` when it runs in that
call's own frame, else the step that made the call below it (`entry - 1` of the direct child). The
anchor's statement line is moved to `b`'s source by `lineMap(before, after)` (common start and end
matched directly, the middle by a line LCS up to 1,000,000 cells; unmatched lines map to null), and
the result is the n-th own-frame run of that line in the partner call (own frame: `depthAt` equals
the call's depth), at the same offset into the statement when that step is still the same statement
in the same frame; inside a library call of the pen's own call, the pen follows into the callee of
the same name at the same offset. `precision` says how it was found: `line` (the n-th run),
`nearest` (the line ran fewer times there: its last run), `beside` (the line was edited: the
statement after the same run of the nearest earlier statement of the frame, at most 16 back, whose
line has a partner), `call` (the partner call's first step), `clamped` (nothing matched below the
top level: `min(t, b.length)`) or `end` (`t = a.length` maps to `b.length`). The work is the
ancestors' child lists and a few binary searches over `lineHits`; it never throws for steps in
`a` (others are clamped first).

### 7.15 Trace files (`trace-file.ts`, `trace-format.ts`, `trace-validate.ts`, `trace-hash.ts`, `trace-open.ts`)

A moment link carries the program and a step in the URL, which stops working past 60,000
characters. A `.sighttrace` file carries the same moment without that limit, plus the what-if chain.
It never stores the trace itself: the VM is deterministic, so a file holds what is needed to record
the run again and a fingerprint to check that the new run is the saved one.

**Layout.** The 8-byte magic `SIGHTTRC`, a little-endian u16 format version (1), a u8 of flags (bit
0: the payload is gzip-compressed; other bits must be 0), then the payload: the bundle as UTF-8
JSON. `encodeTraceFile` compresses with the host's `CompressionStream` when there is one (reached
through `globalThis` with narrow local interfaces, so core stays free of DOM and Node types) and
writes an uncompressed payload otherwise; `encodeTraceFileSync(bundle, gzip?)` and
`decodeTraceFileSync(bytes, gunzip?)` take a codec instead (the CLI passes `node:zlib`).

**Bundle** (`TraceBundle`): `format: 'hindsight-trace'`, `version: 1`, `hindsightVersion`, `title`
(an example title or file name, or null), `source`, `seed`, `schedule` (optional: present only
for the random policy, as `{policy: 'random', quantum, seed}`; absent means round-robin, which is
what every file written before tasks existed means, so the format stays version 1), `input`
(optional in the same way: the text the program read, SPEC §10.2, at most 1,000,000 characters;
absent means none), `maxSteps`
(the real run's step limit), `edits` (the what-if chain, oldest first, as `TimedEdit` fork requests, each on the run the
previous one made), `forkMaxSteps`, `time` (the pen, in `0..length` of the final run), `outcome`
(a summary: `finished`, `step-limit`, `aborted`, or `error` with code, message and 1-based line),
`length`, `output` (the final run's lines), `fingerprint` and `checkpoints`.

**Fingerprint** (`trace-hash.ts`). FNV-1a (64-bit, as two 32-bit halves) over the per-step trace
columns (prototype id, ip, depth and the opcode at that ip) in step order, then the output texts and
the outcome, written as
`fnv1a64:<16 hex digits>`. The same pass records running hashes at every `stride`-th step (at most
1,024 checkpoints), so a replay that differs is located: `firstDifference` names the first
differing checkpoint window, narrowed to one step when the stride is 1.

**Opening.** `replayTrace(deps, bundle)` (and `replayTraceAsync`, in slices, abortable) compiles
the source, records it with the saved seed, schedule, input and step limit, re-applies the edits with `fork` (under
`forkMaxSteps`) and verifies the final run: `{verified: true}`, or `{verified: false, message,
firstDifference}` when another Hindsight version replays differently or an edit can no longer be
applied. It takes `compile`/`record` as dependencies (as `repairSearch` does) so the studio passes
its own engine; `openTraceBundle`, `openTraceFile(bytes, options)` and
`openTraceFileSync(bytes, gunzip?)` in `index.ts` bind the core's. `traceBundle({recording, base,
time, hindsightVersion, title})` describes a recording (the real run behind a what-if is `base`).

**Untrusted input.** Files over 32 MB and payloads over 64 MB (after decompression, enforced while
streaming) are refused; the header, UTF-8 (fatal decoding) and JSON are checked; `validateBundle`
copies every field into a fresh object after checking its type and range (sources up to 200,000
characters, step limits up to 10,000,000, at most 100 edits with literal values and plain names,
integers in range, a well-formed fingerprint), so keys such as `__proto__` are never merged
anywhere. Every failure is a `{ok: false, error}` result, never an exception.

### 7.16 Step profiler (`profile.ts`)

`profile(recording, {justMyCode?, lines?})` says where a run spent its steps. A step is one
instruction (SPEC §10.1), so the numbers are exact and the same on every run. Built from the call
tree (§7.6) and, for lines, one pass over the trace:

- **Functions** (`FunctionProfile`, by proto): calls; **inclusive** steps (a call's span,
  `exit - entry + 1`, or up to N for a call that did not return), counting only the paths on which
  the function is not already running further up, so recursion is not counted twice; **exclusive**
  steps (inclusive minus the callees'); the average and largest call; the first call's entry; the
  function's lines. Lambdas are labeled `lambda@LINE`. Sorted by inclusive, then exclusive steps.
- **Lines** (`LineProfile`): each step counts for the statement line of its instruction (with
  just-my-code, a library step counts for the line the nearest user frame below it is running;
  without it, those steps are `libraryLineSteps`).
- **Stack paths** (`ProfileNode`): every call reached through the same chain of functions is
  aggregated (calls, inclusive, self, first entry), children in order of their first call; the root
  is the top level. `folded` lists the paths with self steps in pre-order as Brendan Gregg's folded
  stacks (`<top level>;main;fib 1234`; `foldedText` joins them) for flame graph tools. A stack
  deeper than `MAX_FOLDED_FRAMES` (128) keeps its first and last 64 frames around one
  `… N frames …` frame, so the text stays linear in the number of paths (10,000 nested calls of
  one function once made it exceed the engine's longest string).

With just-my-code, library calls are transparent: their steps are the exclusive steps of the user
call that made them, and the user functions they call (a callback given to `map`) become that
call's children. Every walk over the tree uses explicit stacks, so deep recursion never reaches the
JavaScript stack.

### 7.17 Contract inference (`infer.ts`, `infer-templates.ts`, `infer-values.ts`, `infer-insert.ts`)

`inferContracts(recording, tree, {fn?, minInputs?, maxCalls?, maxPerFunction?, verify?, seed?,
maxSteps?})` suggests likely `requires`/`ensures` clauses (SPEC §7.16) in the manner of Daikon
(Ernst et al., 2001): what held in every recorded call, not what the author intended.

- **Targets**: every `fn` (declarations and `fn(...)` expressions with block bodies; `fnFunctions`
  finds them by start offset, which is their proto's `debug.span.start`) with at least `minInputs`
  (default 3) returned calls with different argument tuples. Up to `maxCalls` calls (default 200,
  evenly spaced) are read: each argument at entry and after the call (as the postconditions see the
  parameters) and the result, as plain values (`infer-values.ts`, from the inspector's views).
- **Templates** (`infer-templates.ts`) over the identifier parameters and `result`, written with
  builtins only (SPEC §9): type constancy (`type(x) == "number"`), non-nil, sign and bounds
  (`x > 0`, `result >= 0`), order between the result and numeric parameters, list lengths
  (`len(result) == len(xs)`, `len(result) <= len(xs)`, `len(xs) > 0` as a precondition),
  membership and subset (`all(result, |r| contains(xs, r))`), sortedness (`result == sort(result)`),
  `result == x`, small-integer linear relations `result == a * x + b` (found from two calls,
  checked on the rest) and, only when a template fits every call exactly, other pinning
  postconditions.
- **Selection**: a clause is kept when it held in every call read and `minInputs` different inputs
  bore on it; clauses implied by kept ones, trivial ones and clauses the function already has are
  dropped; the rest are ranked pinning first (at most two per function), then by different inputs,
  calls and template, at most `maxPerFunction` (default 6) per function. Each suggestion carries its
  kind, text, template, `pins`, support (calls, different inputs) and an example call with its
  entry step.
- **Verification**: the suggestions are written into the source (`insertContracts`: each clause on
  a line of its own between the parameter list and the body, reporting where every clause landed),
  compiled and recorded with the run's seed and a generous step limit (20 times the run when it
  finished, at least 1,000,000, at most 50,000,000). A clause that fails to compile, or that a
  contract violation names, is withdrawn and the check repeats (at most 24 rounds); `verified`,
  `withdrawn` and `problem` report the outcome. So what is suggested holds on the whole recorded
  run, not just on the calls read.

`withContracts(source, picks)` and `clauseTexts` write chosen suggestions into a program. The
workflow it unlocks: infer contracts on a version you trust and add them; on a later, broken
version the contract oracle (§7.6) answers the bug finder's questions from them (an
`ensures result == ...` clause answers every call it covers). `inferContractsWith(tools, tree,
options)` takes `compile` and `record` as dependencies; `index.ts` binds the core's.

### 7.18 The race finder (`races.ts`)

`exploreSchedules(program, { runs?, seed?, quantum?, programSeed?, maxSteps? })` records a program
with tasks (SPEC §10.6) under `runs` random schedules (default 20, at most 500; schedule seeds
`seed`, `seed + 1`, …, default 1; quantum default 10; the program's own `random()` seed is the
same for every run) and groups the runs by behavior: the outcome (an error by code, message and
place) and the output. Groups come commonest first and keep the recording of their first seed. When
there are two or more, the first two are compared:

- **where**: the first step at which their schedules ran another task or instruction (the trace
  columns), and the first output line that differs (none when only the outcomes differ);
- **why**: `diffRuns` (§7.14) between their recordings: calls aligned per task by the call tree
  (§7.6), with the origins of the difference;
- **race candidates** (`raceCandidates(recording, from, until)`): the places written by more than
  one task in the first run between the divergence and that output (else the end), read from the
  event log with each event's step mapped to its task: globals, locals (a captured variable
  written through an open cell counts as its owner's local), record fields, list elements, and a
  whole list for pushes, inserts, removes and pops. Each comes with its writers (task, name, writes)
  and lines, most writers first, at most 20; a field or element is named after the global or local
  that held the object when it was first written (`account.total`), else `#id`.

`usesTasks` is false when no run spawned (every schedule is then the same run). The work is
bounded by the run count and each run's step limit (default 1,000,000).

## 8. Public API (`src/core/index.ts`)

```ts
lex(source): LexResult                                   // for editors
parse(source): ParseResult
compile(source): CompileResult                           // stages per SPEC §11.2
run(program, { maxSteps?, seed?, onOutput?, schedule? }): RunResult // fast; hooks only for output
record(program, RecordOptions): Recording
recordAsync(program, AsyncRecordOptions): Promise<Recording>
disassemble(program): string
verifyProgram(program): string[]
getLibrarySource(): string
compareRecordings(a, b): RecordingComparison             // what-if: divergence and output diff
parseLiteralValue(text): LiteralResult, formatLiteral(value): string
callTree(recording): CallTree                            // bug finder: the recorded calls
startFinder(tree, call, options), question, answer, undo, verdict, remaining
contractOracle(recording, tree): CallOracle, autoAnswer(state, oracle) // §7.6 automatic answers
contractKeywordStarts(tokens): ReadonlySet<number>       // editors: requires/ensures in position
answerAssertions(tree, state), insertAssertions(source, texts) // §7.6 answers as assertions
eventsBetween, callEffects                               // §7.6, §7.7
dependenceOf, backwardSlice, errorSlice, upstreamWrites  // §7.8
parseQuery, queryRecording, runQuery, queryTimes         // §7.9
whyNot(recording, line): WhyNot                          // §7.10
solveInverse, solveInverseAsync, inverseSearch           // §7.11
repairSearch(recording, request, options), repairExamples, repairExample, crashCulprit // §7.12
parseSweepValues, sweep, sweepAsync, heapEdges, diffHeaps // §7.13
diffRuns(a, b, { maxNodes?, maxCompared?, limit? }): RunDiff // §7.14
withInput(source, name, literal): InputResult             // §7.14
mapMoment(a, b, t, { lines? }): MappedMoment, lineMap(before, after) // §7.14 the same moment
profile(recording, { justMyCode?, lines? }): Profile, foldedText, inclusiveSteps // §7.16
inferContracts(recording, tree, InferOptions): InferResult // §7.17, checked by a re-run
withContracts(source, picks), insertContracts, clauseTexts // §7.17 writing clauses in
exploreSchedules(program, ExploreOptions): ScheduleExploration, raceCandidates // §7.18
taskWaitText(wait, name?), normalSchedule(schedule)      // SPEC §10.6: wait sentences, canonical schedules
timeAfter(call): number                                   // §7.6: the time after a call, per task
sliceProblem(recording): string | null                    // §7.8: why a slice is missing
encodeTraceFile, encodeTraceFileSync, decodeTraceFile,    // §7.15 trace files
  decodeTraceFileSync, validateBundle, traceBundle, fingerprintRecording,
  openTraceFile, openTraceFileSync, openTraceBundle, openTraceBundleAsync,
  replayTrace, replayTraceAsync, verifyTrace, TRACE_FILE_EXTENSION, MAX_TRACE_*
show, repr, LineIndex, and all types from api-types.ts / diagnostics.ts / span.ts / tokens.ts
```

`Recording.fork` and `forkAsync` (§7.5) are methods of every recording. `RunOptions` and
`RecordOptions` take `schedule: { policy: 'round-robin' | 'random', quantum?, seed? }` (SPEC
§10.6); recordings answer `taskSeries()`, `taskAt(t)` and `taskSwitches()` (§7.1), state views
list `tasks` (§7.4), and `NavOptions.allTasks` lets steps cross tasks (§7.2).

`compile` runs the stages of SPEC §11.2 and returns only the first failing stage's diagnostics
(sorted, de-duplicated). It never throws for user input. `run` and `record` agree on outcomes.

## 9. Command-line tool (`src/cli`)

`hindsight <command>`; during development `npm run sight -- <command>`.

The npm package `hindsight-lang` ships the bundle `dist/cli/hindsight.mjs` alone and has no runtime
dependencies: `scripts/build-cli.mjs` fails if anything but a Node built-in is left unbundled, and the
studio's libraries are devDependencies (Vite bundles them). `.github/workflows/release.yml` publishes
it with provenance when a `v*` tag matching the package version is pushed. It signs in to npm
with trusted publishing (OIDC), so the repository holds no npm token.

| command                               | behavior                                                                                                                                                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run FILE [--max-steps N] [--seed S]` | print output; on error print a diagnostic and exit 1                                                                                                                                                                                            |
| `check FILE`                          | compile only; print diagnostics; exit 1 on errors                                                                                                                                                                                               |
| `disasm FILE`                         | print the disassembly                                                                                                                                                                                                                           |
| `replay FILE --at T [--max-steps N]`  | record, then print the state at time `T`: location, frames with locals, globals, output so far                                                                                                                                                  |
| `why FILE --line L --name X`          | record, then list every event in the history of variable `X` declared on line `L`, with times and values; a local's events are grouped by call (the first 50 calls are listed, the rest counted)                                                |
| `test [DIR]`                          | run `.sight` files with annotations (§10.2) using `src/conformance`; summary; exit 1 on failure                                                                                                                                                 |
| `repl`                                | interactive prompt (below)                                                                                                                                                                                                                      |
| `whatif FILE --at T --set NAME=VALUE` | record, fork at step `T` with `NAME` (resolved in the innermost frame: locals, captures, then globals) set to a literal (§7.5), then print the edit, where the futures diverge, both outcomes and an output diff (`-` real run, `+` what-if)    |
| `debug FILE`                          | the bug finder (§7.6) as an interview: one question per call (`r` right, `w` wrong, `n` or `?` not sure, `u` undo, `q` quit), answers read line by line from a terminal or a pipe; ends with the verdict and a code frame of the buggy function |

| `whatif FILE --at T --set NAME=1..20` | a sweep (§7.13): one row per value with its steps, deepest depth, outcome and output change, then the longest run |
| `debug FILE --strategy divide\|top-down` | how questions are chosen (default `divide`, §7.6); questions list side effects and the calls still under suspicion; the verdict is followed by repair previews (§7.12) when a one-token change agrees with the answers |
| `debug FILE [--no-auto] [--no-ask]` | contracts and assertions answer what they can (§7.6), each printed with its evidence (`Question 2: total(...) returned 250 — right (the assertion on line 13)`); `--no-auto`: a person answers every question; `--no-ask`: nobody is asked, the interview stops at the first question without an automatic answer, prints it and exits 3. Exit codes: 0 verdict, 1 stopped without one (quit, input ended, load error), 3 open question under `--no-ask`. After the verdict, the calls you judged right are printed as assertions to add (§7.6) |
| `debug FILE --llm[=anthropic\|openai] [--llm-model M] [--llm-max-calls N] [--llm-min-confidence C]` | AI assistance (§9.2): after the contracts and assertions, a model predicts what each open question's call should return (it is not shown the result); a confident prediction that the VM evaluates and finds equal (or different) answers right (or wrong), printed with its evidence (`Question 3: total(...) returned 275 — right (claude-opus-5-5 expected 275, confidence 0.95)`) and its one-sentence reason, undone with `u` like a contract answer; anything else is left to the person with the reason. After the verdict (unless `--no-ask`), an offer to have the model rewrite the culprit, each candidate checked by the VM against the answers, then a choice of a verified candidate to write to FILE |
| `solve FILE --want TEXT [--output K]` | the inverse what-if (§7.11): earlier values that make output line `K` (default: the last) read `TEXT`; exit 1 when none is found |
| `solve FILE --no-crash` | earlier values that avoid the run's runtime error |
| `query FILE QUERY [--limit N]` | the query language (§7.9); prints up to `N` (default 50) stretches, changes or calls |
| `whynot FILE --line L` | negative provenance (§7.10): the sentence, the guard's line and a `replay` hint |
| `slice FILE [--at T]` | the source with the lines of the backward slice (§7.8) of step `T` marked; default: the runtime error, else the last output line |
| `repair FILE` | repair previews (§7.12) for a run that crashed |
| `repair FILE --llm [--apply N]` | the repair previews, then up to 3 rewrites of the crashed function from the model per round (2 rounds at most), each spliced in, compiled and recorded (§9.2); verified ones print as numbered unified diffs with their behavior change, rejected ones with reasons; `--apply N` writes the Nth verified candidate of this run to FILE. Exit 0 when something verified (or a preview worked), 1 otherwise, 2 for a usage or configuration error |
| `diff A B [--limit N] [--max-steps N] [--seed S]` | differential execution (§7.14): record both files and compare them call by call: both outcomes, the output diff, calls only in A or B, renames, changed calls and the origins (where the difference starts); `--limit` (default 50) caps each list; exit 0 when the runs behave the same, 1 when they differ, 2 for usage or compile trouble (like diff(1)) |
| `diff FILE --set NAME=VALUE` | the same, B being FILE with the top-level `let`/`var` `NAME` initialized to the literal `VALUE` (§7.14) |
| `profile FILE [--top N] [--lines] [--folded] [--max-steps N] [--seed S]` | the step profiler (§7.16), library code folded into its callers: the steps and function count, then the top `N` (default 15) functions by inclusive steps with their share, exclusive steps, calls, average and largest call; `--lines` adds the top `N` lines with their source text; `--folded` prints every folded stack instead (`<top level>;main;fib 1234`, for flame graph tools; not with `--lines` or `--top`). A run that did not finish is profiled up to where it stopped, with a note |
| `infer FILE [--fn NAME] [--write] [--max-steps N] [--seed S]` | contract inference (§7.17): per `fn` (or only `NAME`), its calls and different inputs, then the suggested `requires`/`ensures` clauses with their support and an example call, and whether they were checked by recording the program with them; `--write` adds every suggestion to the function headers in FILE (the only way the file is changed). Exit 1 when `--fn` names no `fn` or the file cannot be written |
| `mcp` | the MCP server (§9.1) |
| `record FILE [-o OUT.sighttrace] [--max-steps N] [--seed S]` | record and write a trace file (§7.15; default name: FILE with the `.sighttrace` extension), then print the steps, outcome, output lines and file size; refuses to overwrite FILE |
| `run`, `replay`, `record` with `--schedule random [--schedule-seed S] [--quantum Q]` | run or record under the random task schedule (SPEC §10.6; schedule seed default 1, quantum default 10; `--schedule round-robin` is the default, and the other two options need `random`); `run` notes on stderr the tasks the main task left unfinished; `replay` lists every task with its status, wait and line |
| `races FILE [--runs N] [--seed S] [--quantum Q] [--max-steps N]` | the race finder (§7.18): record under `N` random schedules (default 20, at most 500; seeds `S`, `S+1`, …, default 1), print each distinct result with its run count and seeds, then for the first two: the step where they diverge, the race candidates (place, writers, lines), the origins of the difference, and a `replay` command for the second; exit 0 when every schedule gives the same result, 1 when results differ, 2 for usage or compile trouble |
| every command that records FILE, with `--input TEXTFILE` | the text the program reads (SPEC §10.2); `-` reads standard input (not for `debug`, whose answers arrive there); `diff` gives both runs the same input, and `replay` hints repeat the option |
| `run`, `replay`, `why`, `whynot`, `slice`, `query` with a `.sighttrace` in place of FILE | the file's program is recorded again with its seed, input, step limit and what-if edits (the what-if run is shown) and verified; a replay that differs prints `warning: …` on stderr and the command carries on; `replay` without `--at` uses the saved pen; `--input`, `--max-steps`, `--seed` and the schedule options do not apply (the file brings its schedule) |

Diagnostics print Rust-style with a code frame and caret underline (`error[E020]: …`, `--> file:3:9`,
the source line, `^^^`, `= hint: …`), colored only when stdout and stderr are both terminals and
`NO_COLOR` is unset. Each command takes exactly the arguments and options listed above; anything
else is a usage error (exit 2), and numeric options must be plain decimal integers. When the reader
of the output goes away (`hindsight run x | head`), the command stops quietly with exit 0. The
command finds out whether it is the program being run by resolving `process.argv[1]` through links,
since npm installs it as a link named `hindsight`.

**REPL**: each accepted entry is appended to the source of all previously accepted entries; the
whole text is compiled and run from scratch with the same seed, and only output events beyond the
previous run's are printed. An entry that fails to compile or raises a runtime error is reported and
discarded (so E022 applies across entries).

### 9.1 MCP server (`src/cli/mcp*.ts`)

`hindsight mcp` serves the debugger over the Model Context Protocol's stdio transport (JSON-RPC
2.0, one message per line; `initialize`, `ping`, `tools/list`, `tools/call`). `mcp.ts` is the
protocol core and the trace store (traces `t1`, `t2`, …; the 16 most recent are kept); the tools
live beside it: `mcp-tools.ts` (one run), `mcp-query.ts`, `mcp-state.ts` (states within budgets),
`mcp-diff.ts`, `mcp-diagnose.ts`, `mcp-repair.ts`, `mcp-verify.ts`, `mcp-find-bug.ts`,
`mcp-profile.ts`, `mcp-infer.ts`, `mcp-trace-file.ts`, with argument readers and JSON forms in
`mcp-shared.ts` and the size guard in `mcp-guard.ts`. Results are JSON text. A
problem with a call is a tool result with `isError`, never a protocol error; sources are limited
to 200,000 characters and `max_steps` to 10,000,000. Tools that analyze a run take `trace_id` or
`source` (recorded as a new trace, with `max_steps`, `seed` and `input`, the text the program reads,
SPEC §10.2; a program compared with a trace reads what that trace read unless `input` is given). Tool descriptions say what each
tool is for and when to use it, and the `initialize` instructions suggest an order. Programs with
tasks (`mcp-races.ts`): `run_trace` takes `schedule` (`{"policy": "random", "seed", "quantum"}`
or `{"policy": "round-robin"}`); outcomes of runs that left tasks unfinished carry
`unfinished_tasks` (task, name, status, wait); `seek_state` adds `tasks` (each task's status, wait,
whether it is running, and its frames innermost first).

| tool                | what it returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run_trace`         | records `source` (or pages through `trace_id`'s output): trace id, steps, outcome, output lines with their steps; `output_offset`/`output_limit` (default the first 100 lines, at most 1,000), `output_total`, and `more_output` naming the next call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `seek_state`        | the state at a step: location, frames innermost first with locals and captures, globals, output so far; `max_depth` (list/record nesting expanded, default 1, at most 8), `max_items` (per list or record, default 20, at most 200; `more` counts the rest), `frames` (`"all"`, `"top"` or N innermost), `include_globals`; `notes` say what was left out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `query_provenance`  | the write that produced a variable's value and the first 50 writes of its history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `query`             | §7.9 in pages (`offset`, `limit`: default 50, at most 500; `next_offset` and `more` when cut); `summary: true` groups all matches (up to 100,000) by line and function (count, first and last step, min and max of numeric values) and collapses runs of consecutive matches on one line into rows such as `total: line 3 ×1,000, steps 21–9,013, values 1–500500`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `fork_whatif`       | forks at a step with a variable set (§7.5): a new trace id, the divergence and the output diff                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `get_divergence`    | a fork against its parent (or two traces of one program): divergence, output diff, the heap references that differ just after it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `why_not`           | §7.10 for a line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `slice`             | §7.8: the slice's lines, the lines that ran, the lines ruled out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `solve`             | §7.11 for an output line or `no_crash`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `diff_runs`         | §7.14 for `source_a`/`source_b`, `trace_a`/`trace_b`, or `source` (or `trace_id`) with `set` (`{"name", "value"}` or `"NAME=VALUE"`; a value is literal text, a string that is not a literal is taken as text, and JSON values are written as literals); both runs are kept as traces; a one-sentence `summary` names the first origin (or the changed input), then come the origins, calls only in A or B, renames and changed calls, each list cut to `limit` (default 20) with its total; with `expectations` (as for `suggest_repairs`) each one is judged in both runs, with a count of those fixed and broken, to confirm a fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `diagnose_failure`  | one round trip. A crash: code, message, hint, line, column, the failing expression; the stack with spans and source lines; the statement running at the failing step and the values of the variables it reads (identifiers that are not field names or record keys; functions left out); the error slice as numbered source lines and the lines ruled out; the causal chain (`upstreamWrites` with names, values with their text, steps and lines; function declarations left out; the last 40); verified crash repairs (§7.12) with `mutants_checked`. A wrong output (`output_index` 0-based or `output_line` 1-based, and `expected`): the same view from the print, with inverse what-if candidates (§7.11). A step-limit run: the stack and the hottest lines. Every result ends with `next_steps` naming tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `suggest_repairs`   | §7.12. `mode: "crash"`, or `"examples"` with `expectations` (`{"call": "average([92, 88, 95])", "expected": "91.66…"}` or `{"function", "args", "returns"}`): each is matched against the recorded user calls by argument texts (both sides in canonical form, by running `repr` on the literal), judged right or wrong (`judged`; `unmatched` lists some recorded calls) and turned into repair examples for the one function judged wrong (or `function`); patches show the line before and after and what the wrong calls return now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `verify_patch`      | an agent's own fix checked by the VM: the original (`trace_id` or `source`) and `patched_source` (the whole program) are both recorded (`max_steps`, `seed`) and compared. A patch that does not compile gives `compile_errors` (code, message, hint, line, column) and the verdict `does-not-compile`; otherwise both outcomes, `crash_fixed`, `contract_failures` (the assertion, precondition or postcondition each run failed), the `expectations` (as for `suggest_repairs`) judged in both runs as in `diff_runs`, and a `diff` summary of §7.14 (summary, origins, changed calls, calls only in a or b, output diff; lists cut to `limit`, default 10). The verdict weighs problems, a failed run (crash, contract, step limit) or an expectation not met: any new one is `regressed`, all gone with none new `fixed`, some gone `improved`, else `unchanged` (the reasons say whether the behavior differs with nothing to judge it); a patch whose program no longer contains the assertion or contract clause the original failed (whitespace aside: deleted or rewritten) keeps that as a remaining problem (`removedCheck`), so it is never `fixed`; `reasons` list regressions first, then fixes, then what remains. The patched run is kept as a trace. `diagnose_failure`, `suggest_repairs` and the `initialize` instructions point to it; the server never calls a model itself |
| `find_bug`          | §7.6 as a stateless interview: each call rebuilds the finder, replays `answers` (`[{"question": id, "answer": "right"/"wrong"/"unsure"}]`) and returns the next question (id, call, arguments, result, side effects, lines, suspects remaining) or the verdict (function, lines, certainty, reason, code) with repair previews from the answers; `strategy` `divide` (default) or `top-down`; answers that were never asked are listed in `unused_answers`; `expectations` (as for `suggest_repairs`) answer the questions about the calls they match (`answered_from_expectations`) through the oracle below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `explore_schedules` | §7.18 for `source` or `trace_id`'s program: `runs` (default 20, at most 200), `seed` (the first schedule seed), `quantum`, `max_steps`, `program_seed`; each distinct result with its run count, seeds, outcome, output and a kept `trace_id` (the five commonest); `divergence`: the two seeds and traces compared, the step where they diverge, the first differing output index, the race candidates (name, writers with task, name and writes, lines) and the first origins of the difference; `note` when the program never started a task                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `export_trace`      | §7.15: a trace (a real run or a what-if, with its edit chain) as a `.sighttrace` file in base64, at `step` (default: the end), with its size and fingerprint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `open_trace`        | §7.15: records a `.sighttrace` file (base64 in `trace_file`) again, re-applies its edits, checks the fingerprint and keeps the run as a new trace; returns what `run_trace` does plus `saved_step`, `verified` and the number of what-if edits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `profile`           | §7.16: `steps`, `outcome`, the top `top` (default 20, at most 200) functions by inclusive steps (function, line, library, calls, inclusive, exclusive, share in percent, average, max, `first_step`) with `functions_total`, the top lines with their text and `lines_total`, and with `folded: true` the heaviest folded stacks; `just_my_code` (default true) folds library calls into their callers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `infer_contracts`   | §7.17: per `fn` (or only `function`) its calls, `calls_read`, different inputs, existing clauses and the suggestions (kind, clause, template, `pins_result`, support, example call and `example_step`) or a note; `verified`, `withdrawn`, `problem`; `min_inputs` (default 3), `max_per_function` (default 6, at most 20), `include_source` returns the program with every suggestion written in; at most 40 functions are listed (`functions_total`). `seed` must be the trace's seed for the check to repeat the run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

A question id is the function name and an FNV-1a digest of the call's memo key (`average#3f2a91c0`;
`name@entry` for calls without a key), so ids are stable across calls and identical calls share
one. `replayInterview(tree, answers, { strategy, oracle, contracts })` answers a question
before the agent is asked when the agent's expectations decide it (`oracle`,
`(details) => answer | null`) or, failing that, the program's contracts and assertions do
(`contracts`, the §7.6 `contractOracle`; `use_contracts: false` turns it off). Contract answers
are listed in `answered_from_contracts` with their reasons.

**Budgets.** Searches are bounded by counts, never by the clock, so results are deterministic:
every repair search (`diagnose_failure`, `suggest_repairs`, `find_bug`; `repairBudget` in
`mcp-repair.ts`) checks at most `max_mutants` mutants (default 120 for `diagnose_failure`, 150
for the others), fewer on long runs so that all mutants together run at most 40,000,000 steps. Every list that can be long says when it was
cut and how to fetch more. Finally, the **size guard** shortens any result whose JSON exceeds
50,000 characters instead of failing: long lists keep their first items, long texts their
beginning, and maps with more than 32 keys their first keys, halving the allowance until the result
fits; a `truncated_by_size_guard` note lists what was cut and the options that ask for less. The
copy is built with an explicit work stack.

### 9.2 AI assistance (`src/cli/llm/*.ts`, `src/cli/ai.ts`)

Optional, in the CLI only: `src/core` stays network-free and the studio (a static site) has none of
it. Nothing leaves the machine unless `--llm` is given; then a notice on stderr names the provider,
model and base URL and says that function source and call values are sent, and the calls and tokens
used are printed on stderr at the end. Every answer of the model is checked by the VM before it
counts, so the model can save questions and propose fixes but never decides alone.

**Providers** (`types.ts`, `config.ts`, `http.ts`, `anthropic.ts`, `openai.ts`, `client.ts`). One
JSON POST per request over the global `fetch` (no dependency: the CLI stays one bundle), through a
narrow `LlmHost` (`env`, `fetch`, `sleep`) so tests script the network (`fake-host.ts`).
`--llm`/`--llm=anthropic` (or `HINDSIGHT_LLM_PROVIDER`) is the Messages API with
`ANTHROPIC_API_KEY` (`ANTHROPIC_BASE_URL` optional), default model `claude-opus-5-5`,
`anthropic-version: 2026-10-21`, `output_config.effort` and a JSON-schema `output_config.format`
where the model takes them, and server-side refusal fallbacks (`fallbacks: "default"`) on the models
that have them; refusals and answers cut off at `max_tokens` are errors. `--llm=openai` is
`POST {HINDSIGHT_LLM_BASE_URL}/chat/completions` for local servers (Ollama, llama.cpp, vLLM, LM
Studio), optional bearer `HINDSIGHT_LLM_API_KEY`, model required (`--llm-model` or
`HINDSIGHT_LLM_MODEL`), temperature 0, the JSON shape asked for in the prompt and read leniently
(`json.ts`: whole text, fenced block, or first `{` to last `}`). Requests time out
(`HINDSIGHT_LLM_TIMEOUT_MS`, default 300 s: a repair at high effort can think for minutes), a 429 (not the spend cap) or 5xx is retried once after
`retry-after` (at most 20 s) or 2 s, and error messages mask the key. `--llm-max-calls` (default 40)
is a hard cap per command; past it the model is not asked. Providers never throw.

**The LLM oracle** (`oracle.ts`, `context.ts`, `values.ts`, `cheatsheet.ts`). `debug --llm` chains
contracts and assertions (`contractOracle`), then the model, then the person. The finder stays
synchronous: when the open question has no automatic answer and the model was not consulted about
it (nor was its answer taken back), `DebugSession` parks it and `settle()` awaits the model, caches
the consultation by the finder's memo key and resumes; the cached answer then flows through
`autoAnswer` like a contract answer (same printing, same `undo`/`declined` handling). The model sees
the function's source with the comment lines above it, the source of up to 6 user functions the call
itself called (6,000 characters), the call with full argument values and a short language cheat
sheet, and is asked to predict the result from the function's evident intent, not by tracing its
code; it is never shown the actual result (that invites agreement). It answers
`{"expected": literal | null, "confidence": 0..1, "why": ...}`. The literal must be one expression;
it is compiled and run as `let expected = (…)` under 100,000 steps, and its value is compared with
the recorded result by language equality (§7.4) through the Recording API with an explicit work
stack, numbers within 1e-9 relative (1e-12 absolute). Equal: right, unless the call changed
anything outside itself (the model judged only the result: those effects are for the person).
Different: wrong (a wrong result is wrong whatever else the call did). The model abstains, and the
person is asked with the reason shown, when the call did not return, the request failed or the cap
was reached, the answer has the wrong shape, `expected` is null or not a value, confidence is below
`--llm-min-confidence` (default 0.8), or the values cannot be compared (functions, iterators,
over 20,000 pairs).

**LLM repair** (`repair.ts`, `repair-verify.ts`, `line-diff.ts`). The target is the innermost user
function at the error, or for a failed precondition (R026) its caller (`crashCulprit`, §7.12;
`repair --llm`), or the verdict's culprit (the debug offer); top-level code
is refused. The model gets the function with its line range and the evidence: for a crash the
error and hint, the user stack and up to 40 lines of the error slice; after an interview the calls
judged right (with their results) and wrong (with the expected value when the model predicted one
confidently, else "something else"), who judged each, and the helpers the culprit called. It
returns up to 3 whole-function rewrites (`{"candidates": [{"function", "explanation"}]}`). Each
must parse as one function of the same name (or one function value, for an unnamed target), is
spliced over the function's span, compiled and recorded with the command's seed under
`max(4 × steps, steps + 50,000)` steps, then held to the evidence: a crash must finish; in examples
mode each call judged right that is made again must return an equal value, each call judged wrong
must be made again and return the expected value (when known) or a different one, and the run must
not fail a contract or assertion or fail where the original did not. A candidate that drops or
rewrites the assertion or contract clause the original run failed is rejected (`removedCheck`):
that hides the failure. Calls are matched across runs
by function name and argument texts (at most 5,000 calls scanned). A verified candidate's
behavior change is summarized with `diffRuns` (outcome, changed output lines, the first origin,
changed calls) and printed as a unified diff (one hunk, common lines trimmed, the region aligned by
an iterative LCS bounded at 250,000 cells); rejected ones print their reasons. If none verifies, a
second (last) round sends each rejected candidate and its reasons back. Nothing is written except
by `--apply N` or the debug offer's explicit choice.

**The MCP server never calls a model**: agents connected over MCP act as the oracle themselves
(`find_bug`) and check their own fixes with `verify_patch`.

## 10. Testing

### 10.1 Unit tests

Every module has co-located tests. Coverage target: 80 %+ lines for `src/core`, `src/conformance`,
`src/cli`, and the non-visual parts of `src/studio`; `vitest.config.ts` fails the coverage run below
the current overall levels, so they cannot drift down unnoticed. Wall-clock budgets live in
`*.perf.test.ts` files, which `npm test` and coverage skip: `npm run test:perf` runs them one file
at a time. Every corpus program and gallery example that compiles must also pass `verifyProgram`. The
VS Code extension's vscode-free modules (`editors/vscode/src/*.test.ts`) run in the same suite and
count toward coverage (§12).

### 10.2 Conformance corpus

`tests/lang/**/*.sight`, run by `tests/corpus.test.ts` and by `hindsight test`, both through
`src/conformance` (annotation parser + checker), both with `maxSteps` 5,000,000 and seed 42.

**Scanning.** Each raw physical line (split as `LineIndex` does) is scanned without regard to
lexical context. Each occurrence of `// expect` starts an annotation that runs to the next
`// expect` on the line or the end of the line. Corpus programs must not contain `// expect` for any
other purpose (including inside strings).

**Forms.**

```
// expect:[ TEXT]
// expect compile error[ CODE][: TEXT][ // hint: HINT]
// expect runtime error[ CODE][: TEXT][ // hint: HINT]
```

`CODE` is `E\d{3}` for compile errors and `R\d{3}` for runtime errors. Anything else that starts with
`// expect` is a malformed annotation and fails the file. `TEXT` and `HINT` have trailing whitespace
removed; a bare `// expect:` expects an empty line.

**Input.** A physical line that holds only `// input:[ TEXT]` (after any indentation) is one line of
the run's input (SPEC §10.2), in file order, with `TEXT` kept as written; without any, the input is
empty. The annotation is read by tests and by the studio's gallery, never by the language: to a
running program it is a comment.

**Output.** The actual lines are the output events' texts joined with `\n`, split on `\n`, each with
trailing whitespace removed. The expected lines are all `expect:` annotations in file order, wherever
they appear. The two sequences must be equal.

**Compile errors.** A file with any compile-error annotation contains no other annotation kind, and
compilation must fail. Every diagnostic must be matched by at least one annotation on its line (same
code if given; message contains `TEXT`; hint contains `HINT` if given), and every annotation must
match at least one diagnostic.

**Runtime errors.** At most one runtime-error annotation per file. The program must compile, print
exactly the expected lines, then fail with a runtime error on the annotation's line whose code,
message and hint match.

**Otherwise** the program must compile, finish within the step limit, and print exactly the expected
lines. The runner also records every passing program and checks that the recording's outputs equal
the fast run's.

**Lines.** A diagnostic's or runtime error's line is the line of its span start (SPEC §10.4, §11.1).

**Tasks.** `tests/lang/tasks/` runs under the default round-robin schedule, which is deterministic,
so expected output is annotated like any other program's and deadlocks as runtime errors (R028).

### 10.3 Time-travel properties (`tests/timetravel.test.ts`, fast-check)

For corpus and generated programs: `stateAt(t)` equals the state reached by a fresh VM run to `t`;
seeking in random orders gives identical views; forward navigation results are `> t` (or `N`) and
backward `< t` (or 0); step over skips sibling calls; `origin` never returns an event at or after
`before`; `restore(snapshot())` then `k` steps equals `k` steps on the original. The brute-force
navigator the steps are compared against follows the running task (§7.2), and
`src/core/tasks-recording.test.ts` checks that random-order seeks in multi-task recordings under a
random schedule equal a fresh run to `t` under the same schedule.

### 10.4 End-to-end (`e2e/`)

Playwright against the dev server with the local Chrome (`channel: 'chrome'`): load, run an example,
step forwards and backwards, scrub the timeline, click output to jump, jump to a variable's origin,
toggle breakpoints, compile errors, sharing links; for programs with tasks
(`studio-tasks.spec.ts`), the swim lanes (lane colors read off the canvas), the deadlock message
and task list, and the schedule picker recording again under seeds 1 and 2. The desktop app has
its own suite, which drives the packed app (§13).

## 11. Studio (`src/studio`)

A single-page React 19 app (CodeMirror 6 editor, zustand store). It imports only
`src/core/index.ts` and runs entirely in the browser or the desktop app (§13): no server and no
network calls; even its fonts are bundled.

### 11.1 Concept

**A strip-chart recorder for programs.** The bottom of the screen is a strip of graph paper on which
the run's call depth is traced, the way a chart recorder traces a signal. A red **pen** marks the
current time. Dragging the pen travels through the run; everything else (the editor highlight, the
call stack, variables, heap and console) shows the program at the pen's time.

### 11.2 Layout

Desktop (≥ 1100 px), one screen, nothing scrolls except inside panels:

```
┌ header: HINDSIGHT wordmark · example picker · Run ▸ (Ctrl/⌘+Enter) · status · settings · help ┐
├ editor (≈ 56 %)                             │ instrument column: CALL STACK / VARIABLES /     │
│ gutters: breakpoints, heat                  │ HEAP / CONSOLE (stacked, each collapsible)      │
├ transport: ⏮ ⟸ ↶ ← ▶/❚❚ → ↷ ⤴ ⟹ ⏭ · tape counter STEP 0 001 234 / 0 056 789 · line, function ┤
└ strip chart: depth trace, event ticks (output), breakpoint hits, watched writes, error flag, pen ┘
```

Tablet (700–1099 px): editor on top, instrument column below as tabs, transport and strip chart
pinned to the bottom. Phone (< 700 px): one column (editor ≈ 40 % height, transport, strip chart,
tabbed panels); the page may scroll vertically, never horizontally.

### 11.3 Behaviors

- **Opens working**: the first load shows a gallery example already recorded, with the pen placed at
  an interesting moment, plus a one-line dismissible hint ("Drag the red pen to travel through
  time · ⟲ shows where a value came from") with a button for the guided tour.
- **Guided tour** (`state/tour.ts`, `chrome/Tour.tsx`): three things to do on the bug hunt, in this
  order: rewind from the crash, ask where `total` came from (⟲), and try a what-if with the score
  the loop skips. A card in the hint's place (fixed to the bottom of a phone's screen, where the
  page scrolls) says what to do and, once the state shows it was done, what happened. The control in
  question is outlined and scrolled into view, and the Variables panel opens for the last two steps.
  Nothing is blocked: Next goes on at any time and puts the pen where the next step starts (the first
  run of a line of the example, `tourMoment`), and "Put the pen back" returns there. The tour is
  about one program: the user's own is kept as for any example, and another program or an edit ends
  the tour. Finishing or closing it (its button, or Escape inside it) dismisses the hint for good;
  the help dialog opens it again. It never starts by itself, so a shared link or the user's own
  program is never replaced unasked.
- **Run**: compiles and records with `recordAsync` (abortable; a new run aborts the old). While
  recording, the strip chart fills in left to right and the status shows the step count. Auto-run
  (default on) re-records 600 ms after the last edit when the program compiles; compile errors show
  as squiggles and in the console, and the previous recording stays visible but marked stale (a
  compile error typed while a recording is in flight keeps the status line; the finished recording
  lands as the stale one).
- **Navigation**: transport buttons and shortcuts: F11 / Shift+F11 step into forward / back;
  F10 / Shift+F10 step over; F7 / Shift+F7 step out; F8 / Shift+F8 continue to breakpoint;
  Home / End; Space toggles playback (statement by statement at an adjustable speed); F9 toggles a
  breakpoint on the cursor line; Ctrl/⌘+Enter runs. With the strip chart focused, ←/→ step into and
  Shift+←/→ step over. Home / End inside the tab strip or the slider belong to that widget, and
  shortcuts are off while a modal dialog is open. Just-my-code (default on) skips library frames.
  Breakpoints follow their lines through edits (dropped with deleted lines).
- **Editor**: Hindsight highlighting from the real lexer (including comments; `requires` and
  `ensures` are keywords only in contract position, found in the token stream by
  `contractKeywordStarts`); diagnostics as lint
  squiggles; the current statement's lines tinted and the current instruction's span outlined; the
  selected caller frame's call span marked differently; clickable breakpoint gutter; a heat gutter
  showing per-line hit counts (log scale) with a tooltip ("ran 1,204 times · click to jump to the
  next run"); inline value hints for the selected frame's live locals at the end of their
  declaration lines; hovering an identifier shows its value at the current time.
- **Call stack**: innermost frame first; library frames dimmed (collapsed with just-my-code);
  clicking a frame selects it (variables and editor follow). For a program with tasks (SPEC §10.6)
  the frames are the running task's, and a **Tasks** list follows (`TaskList.tsx`): every task's
  number, name and status (running, ready, what it waits for, or done with its result) and, for
  the others, their frames with lines; it stays at the end of a finished run, naming the tasks the
  main task left unfinished.
- **Variables**: locals of the selected frame, its captured variables, and globals. Values render as
  expandable trees (lists, records, functions; long lists page through `objectAt`). Values that
  changed since the previous step flash. Every row has **⟲ origin** (move the pen to
  `origin(target, t).time`; the status explains "x was set here") and **history** (marks every event
  of the binding on the strip chart and opens a list with values, plus a sparkline for numbers).
- **Heap**: a graph of objects reachable from the selected frame and globals: variable chips on the
  left, objects as boxes (lists as indexed cells, records as key/value rows, functions with their
  captures), arrows for references. Layout is deterministic and keyed by object id, so boxes keep
  their place as time moves; at most 60 boxes (with a "+N more" note).
- **Console**: one line per output event with its step number. Lines printed after the pen are
  ghosted; the line printed at the pen is marked. Clicking a line moves the pen to the moment it was
  printed. At the end of a failed run the error appears here with its hint and a link to the failing
  moment; a deadlock (R028) lists what every task waits for, one item per task, and a finished run
  that left tasks unfinished says which and what they wait for. Hovering or focusing a line shows its tools, "What led to this?" and "Make this print…",
  over the line's right end; on phones and touch screens they sit under the line at the pen (a tap
  moves the pen there) or under a focused line.
- **Input** (`panels/ProgramInput.tsx`): the text the program reads with `input()` and
  `input_lines()` (SPEC §10.2) stands in a box at the top of the console, typed there or taken from
  a UTF-8 text file (the button, or a drop on the box; at most 1,000,000 characters, as in a trace
  file). It shows when `readsInput` finds either builtin in the program's bytecode, or when there is
  an input the program does not read, and says so then; it folds away. An edit of the box records
  the program again like an edit of the program.
- **Console line menu**: a right-click, the ContextMenu key or Shift+F10 on a console line opens a
  small menu (`chrome/ContextMenu.tsx`, a WAI-ARIA `menu` in a portal, placed inside the viewport):
  Make this print…, What led to this?, Go to this moment, Copy line. Focus moves to the first item;
  the arrow keys, Home and End move; Escape and Tab close it and give focus back to the line; a
  press elsewhere, a scroll or a resize close it. Shift+F10 is not step-over-back on an element
  marked `data-context-menu`. Copy line writes to the clipboard inside the click and, when the
  clipboard refuses, selects the line's text and says to press Ctrl+C (a status line under the
  output). No browser dialogs.
- **Strip chart**: canvas; x = time, y = depth (deeper calls rise like peaks). Graph-paper grid with
  labeled step ticks and a "1 div = N steps" chart-speed readout. Click or drag to move the pen; wheel
  zooms around the cursor; Shift+wheel or dragging the scale pans; double-click resets. Hover shows
  step, line and function. Markers: output events (ticks on the top margin), breakpoint hits, watched
  writes, the error flag at the end. Rendering uses a per-pixel min/max envelope (precomputed
  mipmaps) so 2,000,000 steps draw in a few milliseconds.
- **Swim lanes** (`lib/lanes.ts`, `timeline/chart-lanes.ts`): for a run with tasks the plot splits
  into one band per task (at most 8; further tasks share the last, `+N more`), each labelled
  `2 worker`, with the depth of that task's own steps in its own lane color (`--lane-1`…`--lane-6`,
  light and dark) and its waiting stretches hatched (`--lane-wait`): from the switch at which the
  task blocked to the switch back to it (`Recording.taskSwitches()`), so a stretch includes the
  time after it was woken and before it ran again. Each lane has a min/max mipmap that starts at
  blocks of 8 steps (finer levels are read from the depth and task series), about N/4 small
  integers per lane: 1.4 million steps over four tasks build in about 45 ms and draw in about 6
  ms. The pen's dot and watch marks sit in their task's lane, the readout says "Depth by task" and
  the tooltip names the task. Channel hand-offs are not drawn as connectors.
- **What if** (§7.5): every primitive value of a local, global, captured variable, list element or
  record field has a "What if" button (double-clicking the value works too) that edits it inline as
  a literal at the pen's step. Enter forks the run (`forkAsync`) and shows the new timeline. A
  banner above the strip chart names the edit, the divergence step and how many output lines
  changed, with "Go to divergence" and "Back to the real run"; the chart draws the real run's trace
  faintly behind the fork, with markers at the fork step and the divergence; changed console lines
  are marked. Editing again forks the fork ("2 edits"). Editing the program, running or picking an
  example leaves what-if mode. Focus follows the edit: Enter and Escape return it to the row's
  "What if" button (shown disabled while the fork records), the new banner takes it once the fork is
  shown, and "Back to the real run" leaves it on the strip chart.
- **Bug finder** (§7.6): "Find the bug" in the header opens a non-modal panel (in the desktop
  column, collapsed until opened; a tab on tablet and phone) and interviews the user about the whole
  program, or from the user call at the pen. A question shows a call with its arguments and result:
  Right / Wrong / Not sure (keys r, w, n), Show me (the pen goes to just after the call returned, so
  the other panels show it in context), Undo, Start over. The verdict names the function,
  highlights its lines in the editor and offers "Go to the call". After a runtime error it points at
  the error first; when the program changed since it was recorded, it offers to run it instead.
  An interview belongs to one recording: during a what-if, an interview about the real run waits
  (the panel offers to continue it in the real run, or to start a new one about the what-if). Opening
  the panel from the header moves focus to its question, also when the panel only now appears.
- **Bug finder upgrades** (§7.6, §7.12): interviews halve the suspects by default ("Halve the
  suspects" toggles call order; switching starts the interview over), a question shows the calls
  still under suspicion and what the call changed outside itself, and the verdict lists repair
  previews (searched in the background) with "Apply this change", which replaces the program text.
- **Automatic answers** (§7.6 contract oracle): "Use contracts and assertions" (default on; a toggle
  in the intro and the interview, switching starts the interview over) lets the program's contracts
  and assertions answer what they can after every change (`state/bug-finder.ts`: the session keeps
  its `CallOracle`). The interview lists those answers ("Answered by your contracts and
  assertions": the question number, the call, right or wrong and the reason) and counts them in the
  question numbers; Undo takes the last answer back, automatic or not, and an automatic one taken
  back becomes the user's question. After a failed contract or assertion (R018, R026, R027) "Find
  the bug" starts the interview at once, and the verdict says when no question was needed. Under
  the verdict, "Your answers as assertions" lists the calls the user judged right as `assert`
  lines with "Add to the program" (`insertAssertions`), so the next interview answers them itself.
- **Make it so** (§7.11): every console line has "Make this print…", an inline field holding the
  line's text; Enter searches for an earlier value that makes the line read the edited text. A
  runtime error offers "Make this not happen" and "Try one-token fixes". Answers are sentences with
  "Try it", which forks the run with that value like a manual what-if (on the main thread; the
  search itself runs in the analysis service, §11.7). A search the service cannot run says so.
- **Query bar** (§7.9): a field above the strip chart. Enter runs the query on the run on display
  (in the analysis service; a newer query or another run cancels it): stretches are shaded and
  moments marked on the chart, a summary sits beside the field, Previous and Next move the pen to
  the nearest match, List opens the matches, Escape clears. Marks belong to their recording. A
  query that does not parse says why under the field (`aria-invalid`, `role="alert"`). "Examples"
  opens a menu with one query per form written with the program's own names, read off the lexer's
  tokens (`when depth > 2`, `changed(order.paid)`, `calls(fib) where ret > 20`); choosing one fills
  the field and runs it, and the placeholder shows the same examples.
- **Sweep** (§7.13): typing several values (`1..20`, `1, 5, 27`) in a what-if editor forks the run
  once per value. A banner above the chart lists the runs (value, steps, deepest depth, outcome,
  output change; the longest marked), the chart spans the longest run and draws every run as a
  ghost trace from the fork step; a row opens that run as an ordinary what-if, and "Back to the
  real run" returns to the sweep. The forks run in the analysis service, which keeps only each
  run's summary and depth series (the banner counts values as they finish); opening a row forks
  that one run again on the main thread. Another run shown mid-sweep drops the half sweep.
- **Why a line did not run** (§7.10): a statement that never ran has a hollow mark in the heat
  gutter; clicking it (or Shift+F9 on the cursor line) opens the explanation as a CodeMirror block
  widget directly under the line (`editor/why-not-widget.ts`, a `StateField` providing
  `Decoration.widget({block: true})`), laid out from the `WhyNot`'s structured fields: the guard's
  condition, its value at the decision step and the operands with where they were set ("`if total
  > 80`was false at step 412 because`total` was 72, set at step 410 (line 2)"), with Go to the
  > decision / Go to where it was set / Close. Focus moves into the widget; Escape closes it and
  > returns focus to the editor; an edit closes it. The guard's line gets a diamond badge in the lab
  > gutter.
- **Lines that led here** (§7.8): after a runtime error (runs up to 1,000,000 steps) the lines
  outside the error's backward slice are dimmed, with a chip to show all lines; "What led here?"
  (the pen's step) and "What led to this?" (a console line: the pen moves to it and the step that
  printed it is traced; the chip calls it "output line 3") do the same for any step, until
  dismissed, so the pen can explore the causes. The lab gutter (between the heat bars and the code)
  draws a causal bar on every line of the slice and an arrowhead on the line where the traced step
  ran (the effect); dimming stays. The strip chart shades the slice's steps and draws a rug under
  the baseline, per pixel column from an OR-pyramid of the step marks (`lib/mark-pyramid.ts`, so a
  million-step run draws in milliseconds). The chip lists the causal chain from `upstreamWrites`,
  newest first (`total = 72 · step 410 · line 8`, each a jump to just after the write), four at a
  time with "+N more". The slice is computed by the analysis service after display, never while
  typing.
- **Heap ghost edges** (§7.13): during a what-if, references only the what-if has are drawn solid
  in the ok colour and references only the real run has (at the same step) dashed in the error
  colour, with a legend and a text description.
- **Profile** (§7.16): an instrument panel (desktop: last in the column, collapsed at first and
  computed only while open; tablet and phone: a tab) with the run's steps and functions and two
  views. The flame chart is an icicle drawn on canvas: stack paths aggregated from the call tree
  (`ProfileNode`, sent flat from the analysis service as `FlameNode`s with their left edges, so a
  deep recursion never makes `structuredClone` recurse; paths under 1/8,000 of the run and anything
  past 20,000 paths are left out and counted), the top level spanning the width, each call level a
  18 px row below its caller, widths by inclusive steps, labels where a box is at least 24 px wide,
  user and library code in their own token colours (`--marker-soft`/`--surface-sunken`, the hovered
  box `--pen-soft`), at most 160 rows. Hovering a box shows its name, steps, calls, share and path;
  clicking it moves the pen to the first call of that path. The table view (the accessible one) lists
  the functions (calls, inclusive, own, average, largest, share; each name moves the pen to its
  first call) and the busiest lines. It follows just-my-code.
- **Suggest contracts** (§7.17): while the editor's cursor is on the line a named `fn` starts on,
  a chip in the editor's corner offers "Suggest contracts for NAME"; the selected call stack frame
  of a user function has a "Contracts" button. Either opens a card (non-modal, Escape closes it)
  that asks the analysis service's search lane for `inferContracts` on the shown run (only a real
  run of the editor's program) and lists the clauses with checkboxes (all checked), their support
  ("held in 12 calls with 5 different inputs", "pins the result down") and an example call that
  moves the pen to it, with the withdrawn count and any problem. "Add to the function" writes the
  checked clauses into the `fn` header (`withContracts`) through `setSource`, so the program
  records again and the pen keeps its place; it is disabled while the editor's program differs
  from the recorded one.
- **Since your edit** (§7.14): when an edited program has been recorded again (`editRun` in the
  store: the run before the edit, the new run and how the pen was carried over), the analysis
  service compares the two runs once the new one is on screen (`diffRuns` with at most 20,000
  calls aligned and 2,000 pairs compared, lists of 20; skipped when either run is over 300,000
  steps or while the program is being edited again, and never on the main thread's typing path).
  A strip above the transport says "output -2 +3 · starts in average · 4 changed calls · pen kept
  in fib" (or "behaves the same"); Show lists where the change starts (origins, grouped with a
  count), the changed calls (`average(xs = [1, 2]): returned 1.5 -> returned 1`, or what changed
  when the results read the same) and the changed output lines, each moving the pen in the new
  run; the strip can be dismissed for that edit.
- **Keep my place after edits** (setting, default on): when an edited program lands, the pen goes
  to the same moment of the new run (`mapMoment`, §7.14: the call it was in, found through the
  call-tree alignment, and in it the n-th run of the same line, with the fallbacks there) instead
  of the same step number; runs over 2,000,000 steps, the setting off or an engine without
  `mapMoment` keep the step number, and a pen at the end stays at the end. Loading an example or a
  link is not an edit.
- **Status**: recording progress; "Finished · 56,789 steps · 12 lines"; "Runtime error on line 7 · …"
  (click to jump); "Step limit reached · Record 2M more" (calls `extendAsync`).
- **Settings**: step budget (500 k / 2 M / 10 M), just-my-code, auto-run, keep my place after
  edits, instruction-level stepping (adds a step-instruction button, shows `opName` and operand
  temps), theme, and the **task schedule** (`ScheduleSetting.tsx`): round-robin, or random with
  a seed, a quantum and "Next seed". With auto-run on, changing the schedule records the program
  again at once, so another interleaving is one click away. Settings stored before a setting
  existed load with its default (`storedSettings`).
- **Sharing**: "Copy link" puts the program in the URL fragment (`#src=` + base64url of the UTF-8
  source, uncompressed; programs over 60,000 characters are not linked) with the pen's step
  (`&t=`), making a moment link: opening it records the program and puts the pen at that step, so a
  bug report opens on the bug. A link replays the real run, so during a what-if its step is at most
  the first edit's, where both futures are still the same. A program's input (SPEC §10.2) follows as
  `&in=`, encoded like the program and counted with it. Inside the desktop app the button copies
  a `hindsight://` link instead (§13; up to 30,000 characters, past which it suggests saving the
  program as a file), and the single-file build (§11.6) copies the source text. Opening such a link loads
  that program, stores it as the current source and removes the fragment (`history.replaceState`),
  so the link is used once and later edits survive a reload; a link pasted into an open studio
  loads on `hashchange` like an example (it runs only when auto-run is on). The current source and
  settings persist in `localStorage` (every access wrapped in try/catch), with the program's input
  beside it (`hindsight:input`).
- **Trace files**: the Share group's second button opens a menu with "Download trace" (the run on
  display as a `.sighttrace` file, §7.15, named after the program's `// title:` header, else
  `program.sighttrace`, with its what-if edits and the pen) and "Open trace…" (a file input); a
  `.sighttrace` dropped on the editor opens too (capture-phase handlers on the editor root, ahead of
  CodeMirror's text drop). Opening keeps the user's program as for a link, records the file's
  program with `replayTraceAsync` (it supersedes a run in flight, and a newer run wins), re-applies
  the what-if edits so the what-if banner shows the fork against the real run, puts the pen on the
  saved step and says so in a notice; a fingerprint mismatch or an edit that no longer applies is an
  error-tone notice, and a damaged file leaves the program untouched (`state/trace.ts`,
  `lib/trace-download.ts`, `chrome/TraceMenu.tsx`, `editor/trace-drop.ts`).
- **Previous program**: only one program is stored, so before a share link, an example, a trace or
  (in the desktop app) a program file or File > New replaces a program the user wrote, that program is kept as `hindsight:previous-source` (its input as `hindsight:previous-input`). Text that arrived
  with a link or an example and has not been edited is not the user's (`hindsight:source-delivered`
  marks it across reloads), so it is never kept: a page that opens two links in a row cannot push
  the user's program out. The copy is read back; if storage refused it, the new program is shown but
  not saved over the old one until the user edits. A notice says so and offers Restore, and while a
  program is kept the Examples menu ends with "Your previous program". Restoring swaps when the
  program it replaces is the user's own. The slot holds one program: the most recent the user wrote.
- **Crash guard**: a "run in progress" marker is stored while a recording runs and cleared once the
  finished recording has been displayed (displaying it replays the program up to the pen, which can
  freeze the tab too). If it is still set on page load (the last run froze or crashed the tab), the
  studio loads the program without running it and says "The last run did not finish. Press Run to
  try again."
- **Help**: a dialog with a way into the guided tour, the shortcuts and a one-page language cheat sheet.

### 11.4 Visual identity

- **Light theme (default `:root`)**: graph-paper ground with a faint green-grey grid, blue-black ink
  for text and the trace, recorder-pen red for the pen and errors, a cobalt event-marker blue for
  breakpoints, output ticks and provenance. **Dark theme**: blue-graphite ground, faint cyan grid,
  pale ink, a brighter pen red and a lighter cobalt.
- **Type**: Barlow Condensed (uppercase, letter-spaced instrument labels and the wordmark), Barlow
  (interface text), JetBrains Mono (code, values, the tape counter with tabular digits), with system
  fallbacks. Self-hosted, so the studio works offline: `styles/fonts.css` declares woff2 files from
  the `@fontsource` packages (devDependencies, bundled by Vite), Latin and Latin Extended subsets
  only, the latter loaded only for text that needs it (`unicode-range`). The single-file build
  inlines them all (about 320 KB of the page).
- Panels read as instrument modules: hairline rules and small uppercase labels, not heavy cards.
  Transport icons are inline SVG. One orchestrated motion moment: the pen writing the chart while a
  run records. `prefers-reduced-motion` disables animation.
- Colors are tokens only (`src/studio/styles/tokens.css`): every token defined on bare `:root`
  (light), redefined under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }`
  and `:root[data-theme="dark"]`; `body` sets an explicit background. The theme toggle sets
  `data-theme` on `<html>`.

### 11.5 Code structure

```
src/studio/
  main.tsx  App.tsx
  state/     store.ts (zustand: source, compile result, recording, time, selection, breakpoints,
             settings, watch target; actions) · session.ts (compile/record orchestration, abort,
             debounce) · selectors.ts
             · lab.ts (query marks, sweeps, why-not, slices) · use-search.ts (a search per component)
             · keep-place.ts (the pen after an edit, the edit behind a run)
  lib/       format.ts · timeline-math.ts (zoom, pan, ticks, envelopes) · heap-layout.ts ·
             share.ts · storage.ts · shortcuts.ts · mark-pyramid.ts (per-pixel step marks) ·
             clipboard.ts      (pure, unit-tested)
  analysis/  the analysis service (§11.7): protocol.ts · run-description.ts · compute.ts ·
             handler.ts (worker side) · client.ts (main side) · local.ts (main-thread fallback) ·
             service.ts · analysis.worker.ts · analysis-worker-factory{,.inline}.ts
  editor/    Editor.tsx · EditorLab.tsx (slice chip, causal chain) · language.ts · decorations.ts ·
             gutters.ts · lab-gutter.ts · lab-lines.ts · why-not-widget.ts · lint.ts · theme.ts
  timeline/  StripChart.tsx · Transport.tsx · TapeCounter.tsx · QueryBar.tsx · QueryExamples.tsx ·
             query-examples.ts · SweepBanner.tsx · chart-lab.ts
  panels/    CallStack.tsx · Variables.tsx · ValueTree.tsx · HeapGraph.tsx · Console.tsx ·
             ConsoleLine.tsx · ProgramInput.tsx · MakeItSo.tsx · RepairPreviews.tsx · History.tsx
  chrome/    Header.tsx · ExamplePicker.tsx · Settings.tsx · HelpDialog.tsx · Status.tsx ·
             ContextMenu.tsx · Share.tsx · Tour.tsx
  desktop/   bridge.ts (the contract with the desktop app; hindsight:// links) · connect.ts (§13)
  insight/   ProfilePanel.tsx · profile-model.ts · flame-draw.ts · ContractsCard.tsx ·
             contracts-model.ts · contracts-state.ts · EditDiffStrip.tsx · compute.ts (the
             analyses, shared by worker and fallback) · insight-protocol.ts · use-insight.ts
  styles/    fonts.css · tokens.css · base.css (+ one CSS file per component folder)
  examples.ts  (loads /examples/*.sight via import.meta.glob with `?raw`; reads `// title:` and
               `// summary:` header comments)
```

### 11.6 Single-file build

`npm run build:page` produces `dist/page/index.html` with all JavaScript and CSS inlined (a small
local Vite plugin, no extra dependency), suitable for publishing as one self-contained page. It must
respect the page rules: a two-to-four-word `<title>` ("Hindsight Studio"), side gutters of
`max(16px, env(safe-area-inset-left/right, 0px))`, `height: 100%` instead of `100vh`, no horizontal
page scroll at 400 px, no `alert`/`confirm`/`prompt`, clipboard writes inside click handlers with a
select-the-text fallback, and storage access wrapped in try/catch.

### 11.7 Analysis worker (`src/studio/analysis`)

The heavy analyses run off the main thread: backward slices (dependence replay), queries, the
inverse what-if (Make it so), repair previews (Try one-token fixes and the bug finder's verdict),
sweep forks, and the insight requests (`insight/insight-protocol.ts`): `profile` (a single pass),
`infer` (a search: inference records the program again to check its clauses) and `runDiff` (the
shown run against `previous`, a `RunDescription` of the run before an edit, which the worker
records again; the main-thread fallback uses the original recording, which `recordingOf` finds
by description). Components ask one page-wide service (`analysisService()`, or `analyze()`, which
also checks the answer's kind) with a request, an `AbortSignal` and, for sweeps, a progress
callback.

- **Runs as data**: a `Recording` cannot cross a thread boundary, so a request carries a
  `RunDescription` instead: `{source, seed, schedule?, maxSteps, edits, length, outcome}`, where
  `edits` is the what-if chain the recording was forked with (`Recording.whatIf.edits`) and
  `schedule` the task schedule it ran under (absent for round-robin), `input` the text it read
  (absent for none). The worker compiles and
  records the program again (`record` with the same seed, schedule, input and step limit) and repeats each fork
  request in time order; recording is deterministic, so this is the same run step for step, which
  it checks against `length` and `outcome`. A run the user stopped (`aborted`) cannot be described
  and runs on the main thread. The worker keeps the last run it recorded, so several analyses of
  one run record it once.
- **Results are plain data**: slice summaries (lines, per-step marks, the causal chain, the effect
  line), query outcomes, inverse and repair results, and sweep run summaries (length, outcome,
  comparison, deepest depth and the depth series for the ghost trace). Typed arrays travel as
  transferables. The main thread keeps its own recording for display and does the cheap follow-ups
  itself: the single fork behind "Try it" and behind opening a sweep row.
- **Protocol** (`protocol.ts`): `analyze {id, run, request}` and `cancel {id}` to the worker;
  `ready`, `done {id, result}`, `progress {id, done}` (sweeps), `cancelled {id}` and
  `failed {id, error}` back. The worker side (`handler.ts`, free of worker globals) runs one job at
  a time; searches are generators that pause after every fork or mutant and look for cancels
  between 40 ms slices.
- **Client** (`client.ts`): two lanes, each with its own worker started on first use, for single
  passes (slices, queries) and searches (solve, repairs, sweeps), so a long search never holds up a
  slice; a lane sends one job at a time. Cancelling a queued job drops it; a search in flight is
  told to stop; a pass nobody waits for is abandoned with its worker (terminate and respawn) when
  other work arrives. The same job asked for again right after it was cancelled (React's
  development double effects) carries on.
- **Fallback** (`local.ts`): when `Worker` is missing (jsdom tests), a worker fails to start or
  crashes, the run cannot be described or recorded again, or the worker reports `failed`, the job
  runs on the main thread with the original code paths: single passes after a paint, searches in
  12 ms slices (`solveInverseAsync`, `sweepAsync`, the repair generator).
- **Bundling**: the normal build starts the worker with
  `new Worker(new URL('./analysis.worker.ts', import.meta.url), {type: 'module'})`, which Vite
  emits as its own chunk; the single-file page build (`vite.page.config.ts`) aliases
  `analysis-worker-factory.ts` to an inline variant (`?worker&inline`, a blob URL), so the page
  stays one self-contained file.

## 12. VS Code extension (`editors/vscode`)

A separate package (`hindsight-vscode`, engines `vscode ^1.90.0`, activation `onLanguage:sight`)
that bundles the core; it is never published from CI.

- **Declarative parts.** `language-configuration.json` (`//` and nesting `/* */` comments, brackets;
  `{` auto-closes inside strings too, for interpolation) and `syntaxes/sight.tmLanguage.json`:
  keywords exactly SPEC §2.4, builtins exactly `BUILTIN_NAMES`, `requires`/`ensures` as keywords
  only between a `fn`'s parameter list and its body, strings with escapes and nested `{expr}`
  interpolation. The grammar contribution maps `meta.embedded.line.sight` to token type `other`, so
  quotes and brackets inside an interpolation behave as code. `src/manifest.test.ts` keeps these
  files in step with the core (keywords, builtins) and with the code (command ids, setting bounds).
- **vscode-free modules** (`src/analysis.ts`, `view.ts`, `run-scheduler.ts`, `studio-link.ts`):
  `analyze` compiles and records with `recordAsync` (slices, an abort flag) and turns diagnostics
  and the runtime error into 1-based problems; call counts come from one pass over the depth series
  (a call begins where the depth rises, the call tree's rule, §7.6); never-ran lenses group the
  consecutive statement lines with no `lineHits`; `crashSlice` uses `errorSlice`. Open in Studio
  links (`studio-link.ts`) are `hindsight://open` links built with the desktop app's `appLink`
  (30,000 characters, §13) unless `hindsight.studioUrl` names an http(s) studio, whose links reuse
  the studio's `shareFragment` (60,000 characters); any other setting is an error. `RunScheduler` debounces saves per
  document (300 ms) and aborts the run in flight when a newer one starts; a superseded run's result
  is dropped. The root `npm run typecheck`, `lint` and `test` cover these modules.
- **Glue** (`src/glue/`, the only code importing `vscode`; checked by `editors/vscode/tsconfig.json`
  against `@types/vscode` and `@types/node` installed in `editors/vscode/node_modules`): each result
  remembers the document version it recorded, and lenses and commands use it only while the
  document still has that version (editing hides the lenses until the next save; "fresh" commands
  re-run first). Open in Studio passes the URL to `env.openExternal` as a string, because a `Uri`
  would percent-encode the fragment's `=` and `&`. A program's input (SPEC §10.2) is the file
  `hindsight.inputFile` names, relative to the program's folder; each result remembers the text it
  read (Open in Studio sends it along), and saving that file or changing the setting drops the
  result and records again. A file that cannot be read is said in the output channel and gives an
  empty input.
- **Build.** `scripts/build.mjs` bundles `src/glue/extension.ts` with esbuild into
  `dist/extension.js` (CommonJS, Node 20; only `vscode` and Node built-ins may stay external, else
  the build fails). `scripts/smoke.mjs` loads that bundle against `scripts/fake-vscode.mjs` and
  drives it (open, save, edit, close, every command). `npm run package` (vsce) writes the `.vsix`,
  which is git-ignored. The CI job `vscode` runs `npm ci`, `typecheck`, `build` and `smoke` in
  `editors/vscode`, which needs nothing from the root's dependencies.

## 13. Desktop app (`desktop/`)

An Electron app with its own `package.json` and lockfile (like the extension) that shows the built
studio (`dist/studio`, so `npm run build:studio` comes first) in a window of its own and adds what a
browser tab cannot: files on disk, file associations and `hindsight://` links. Its commands
(`npm ci`, `build`, `start`, `pack`, `dist`, `e2e`) and its own layout are in `desktop/README.md`.

- **Loading the studio.** The main process serves `dist/studio` from a privileged custom protocol
  (standard and secure, so the studio's module scripts, its analysis worker and `localStorage`
  behave as on a web origin) with a strict Content-Security-Policy. The studio makes no network
  requests, fonts included (§11.4), so the app works offline.
- **The bridge.** A preload script, sandboxed and with context isolation, exposes the
  `DesktopBridge` of `src/studio/desktop/bridge.ts` as `window.hindsightDesktop`; that module is
  the whole contract between the two sides, and pure, so the main process bundles it too. The
  studio owns the program text; the app owns windows, menus, files and links. The app sends open
  requests (`program`: a file's text, path and name; `trace`: a file's bytes; `link`: a validated
  `#src=…` fragment) and menu commands (`save`, `save-as`, `new`, `save-and-close`). The studio
  asks the app to write the program (`saveProgram`, answered with `ok` and the path and name,
  `cancelled`, or `failed` with a message; when it asks for a file, an optional `suggestion` is
  where the Save dialog starts) and reports `{name, dirty}` (`setDocument`) for the
  title bar and the "unsaved changes" prompt. `ready()` says the studio is listening: requests that
  arrived before it (files and links passed at launch) are delivered after it.
- **The studio's side** (`src/studio/desktop/connect.ts`, wired in `state/studio.ts` only when the
  bridge exists; a browser has none and nothing changes). `connectDesktop` subscribes to requests
  and commands, reports the document, then calls `ready()`. A program file opens like a link,
  keeping the user's own program (`openProgramFile`, §11.3), and becomes the document
  `{path, name, savedSource}`. A link (`openSharedSource`) and a trace (`openTraceFile`) leave the
  document; a trace only once its program has replaced the editor's, so a file that cannot be read
  changes nothing. `new` starts an empty program that belongs to no file (`newProgram`). A whole
  program the studio loads by itself (a gallery example, Restore, a trace from its own menu) leaves
  the document too: the store's `programLoads` counts such loads, which edits never change, so the
  connection tells them from typing and Save never writes them over the opened file. Save
  writes to the document's path, or asks when there is none; Save As always asks;
  `save-and-close` saves exactly as Save does, always with one `saveProgram` call (even with
  nothing to save), and the app closes the window once that save succeeds. Saves run one at a
  time, so a second Save writes to the file the first one chose. A successful save makes the text
  it wrote the document's `savedSource`; a failure is an error notice (`showNotice`); a cancel
  does nothing; a program opened while a save dialog was up does not take the saved file. `dirty`
  is `path !== null && source !== savedSource`; `setDocument` is called only when `{name, dirty}`
  changes, once per replacement and never with its intermediate states.
- **The app's side** (`desktop/src`; the rules are pure modules with unit tests, the Electron glue
  in `desktop/src/glue` only carries them out). Closing or quitting a window whose document is
  dirty asks Save / Don't Save / Cancel; so does anything that would replace the program (an open
  request of any kind, or `new`), and requests that come while that question is open, or while
  the window's own close question is, wait with it (`replace-guard.ts`). Save sends the studio
  `save-and-close` or `save`, and the window closes, or the waiting requests go through, only once
  a save has succeeded and the studio then reports the document clean: an older save that was
  already under way may finish first. A save that fails, is cancelled or takes more than 10 s
  keeps the window and the program, and ends a quit in progress (`document.ts`). `new` waits for a
  page that is still loading as open requests do. Saves are atomic (`atomic-write.ts`: a new file
  beside the target, flushed, then renamed over it, following symbolic links and keeping
  permissions). File names are checked by the rules of the system the app runs on (macOS and
  Linux allow anything but `/` and NUL), and a file that cannot be handed to the studio is an
  error message, never dropped in silence. A page that ends while its window lives (crashed,
  killed, or reported as a "clean exit", as Linux does for a killed renderer) is offered a reload.
- **`hindsight://` links**: `hindsight://open/#src=<base64url of the UTF-8 source>[&t=N]`, the
  share link's fragment (§11.3) behind a fixed scheme and host. `appLink` builds them;
  `fragmentOfAppLink` accepts only scheme `hindsight`, host `open`, no path, query, credentials or
  port, and a program that decodes, and returns the fragment the app passes on. A link is at most
  30,000 characters (`MAX_APP_LINK_LENGTH`): Windows hands it to the app on a command line, which
  holds at most 32,767, so links stay below that on every system and longer programs travel as
  files. In the app, Copy link copies these links; the VS Code extension opens them (§12).
- **One instance.** Opening a file or a link while the app runs hands it to the running app (a
  second launch's command line on Windows and Linux, `open-file` and `open-url` events on macOS)
  instead of starting another copy.
- **File associations.** `.sight` files open as programs and `.sighttrace` files as traces, and the
  app registers the `hindsight` scheme with the OS. The Windows and macOS installers set these up;
  on Linux the `.deb` does (its `.desktop` entry, named after `desktopName`, which Electron also
  uses as the window's app_id), while an AppImage needs a desktop-integration tool such as
  AppImageLauncher.
- **Packaging.** electron-builder writes the installers to `desktop/release/` under names without
  a version, so `https://github.com/Ajaypranav25/Hindsight/releases/latest/download/<name>` always
  serves the newest: `Hindsight-Setup-x64.exe` (NSIS, installed per user in
  `%LOCALAPPDATA%\Programs\hindsight-desktop`), `Hindsight-mac-arm64.dmg` and
  `Hindsight-mac-x64.dmg` (each also as a `.zip`), `Hindsight-linux-amd64.deb` and
  `Hindsight-linux-x86_64.AppImage`, plus `SHA256SUMS.txt`. The app is not signed with a developer
  certificate: macOS builds are signed ad hoc (Apple silicon runs no unsigned code at all), so
  Gatekeeper asks once (System Settings > Privacy & Security > Open Anyway), and Windows
  SmartScreen warns once (More info > Run anyway). On Linux the `.deb` is preferred: it installs an
  AppArmor profile, so Chromium's sandbox works on Ubuntu 24.04; the AppImage needs FUSE 2
  (`libfuse2`, `libfuse2t64` on 24.04, or `--appimage-extract-and-run`), and where unprivileged
  user namespaces are blocked its launcher starts the app with `--no-sandbox`.
- **CI and releases.** CI builds the studio and the app and runs the desktop end-to-end tests
  (Playwright driving the packed app) on Windows, macOS and Linux. The release workflow runs the
  same tests before it builds the installers on each system; npm publishing waits for those
  builds, and the GitHub Release that carries the installers and `SHA256SUMS.txt` waits for both.
  A tag with a hyphen makes a prerelease, which never becomes the latest.
