# Architecture (Milestone 0 proposal, kept for history)

## 1. Environment findings (this machine)
GCC 16.2, GDB 18.1 (Python API), Node 22, VS Code 1.144. **No LLDB, no Clang, no Valgrind.**
The brief assumed LLDB; the debugger must be pluggable. See decision D1.

## 2. Proof of concept (poc/)
`tracer.py` single-steps a real `-g -O0` process under GDB and emits JSONL events
(line, function, locals, pointees). Run on a linked-list push/remove program.
What it showed (verified by running it):

| Finding | Consequence |
|---|---|
| Real execution can be stepped and locals/pointees read | Debugger-based tracing is feasible |
| `n->next = head` (line 6) produced **no** event: it changes heap, not a local | Must diff *reachable heap objects by address*, not locals by name |
| `Node** pp = &head` points into the stack, then to the `next` *field* of a heap node | Need interior-pointer resolution (address -> object + field) |
| Uninitialized locals read as garbage (`next = 0xe283...`, `dead = 0x1`) | Must mark "not yet initialized" (scope/line-based) or the UI shows fabricated pointers |
| After `delete dead`, `dead` is dangling and reads freed memory (`val: 1046`) | Need allocation tracking (malloc/free interception) to mark objects FREED |
| `step` into libc/`new` is slow and noisy | Skip non-user frames with `finish`; step cost is ~ms per line |

PoC limits: not yet tested for speed on long loops, STL types, inlined/-O2 code,
or destructors. Throwaway code; not the basis of the product.

## 3. Key decisions
- **D1 Debugger: GDB (Python API) first, behind a `DebuggerBackend` interface; LLDB backend later.**
  LLDB is not installed and its Python bindings are awkward to ship; GDB is present. The
  interface keeps the choice reversible.
- **D2 Tracing: debugger single-step + malloc/free hooks (LD_PRELOAD shim), not compiler instrumentation.**
  Instrumentation (Clang pass / ASan-style) gives exact write events (fixes the "heap write with no event"
  problem) but needs Clang and rebuilds user code. Debugger stepping works on unmodified code. Hybrid
  (hardware watchpoints on discovered node memory) is the planned answer to missed heap writes; per-line
  heap diffing is the baseline.
- **D3 State model: per-step snapshot of an address-keyed object graph.**
  `Snapshot = { stack frames, objects[addr] = {type, fields, state: LIVE|FREED|UNINIT}, pointers }`.
  Events are derived from snapshot diffs. Store a keyframe snapshot every N steps + deltas;
  backward navigation = apply inverse deltas, never rerun.
- **D4 Structure recognition is heuristic and shown as such.** Rule: a struct with a self-typed pointer field
  = node; 1 self-pointer = list, 2 = (doubly list | binary tree, disambiguated by field names and by
  back-edge check on the *actual graph*). Adapters return a confidence + the raw graph is always
  available as fallback view ("generic pointer graph"). Never invents edges; edges come only from
  real pointer values pointing into LIVE objects.
- **D5 Process isolation:** debugger and inferior run in a child process, with `ulimit`/rlimits
  (CPU time, memory, output), wall-clock timeout, temp dir cwd. Stronger (bubblewrap/namespaces,
  containers) is a Milestone 6 item. Extension host only talks JSON.
- **D6 Frontend:** React + SVG in a Webview, fed only by `Snapshot` + `Event` JSON; knows nothing of GDB.
- **D7 Language:** TypeScript for extension + core (+ tracer-side logic). The GDB-side script is Python
  (required by GDB) and kept thin: it emits raw observations; normalization lives in TS `core/`.
- **D8 Event schema versioned** (`"schema": 1`), documented in `docs/events.md` and validated in tests.

## 4. Components
| Component | Responsibility | Depends on |
|---|---|---|
| `extension/` | commands, "Visualize Code", input prompts, spawn engine, webview host | core types |
| `engine/` | compile (configurable compiler), run under backend, emit raw observations (JSONL stream) | gdb, shim |
| `core/` | schema, normalizer, history/snapshots/diff, adapters (array, list, tree...) | none (pure TS, unit-testable) |
| `webview/` | render snapshots, controls, timeline, inspector | core types only |

Data flow: `engine -> raw JSONL -> core normalizer -> History -> adapters -> VisualizationState -> webview`.
Repository layout follows your suggestion unchanged.

## 5. Risks
1. **Missed heap writes between steps** (seen in PoC). Mitigate: per-step reachable-heap diff; watchpoints.
2. **-O2 / inlining** breaks line stepping and locals. Compile with `-O0 -g`, ignore user flags that override it.
3. **STL containers** (vector, map): need pretty-printers/known layouts; libstdc++-specific. Start with vector via GDB printers.
4. **Performance**: Python-API stepping ~ ms/step; cap steps (default 20k) and document it. Loops with millions of iterations need "step over" granularity.
5. **Uninitialized/dangling reads** must be flagged, not displayed as valid (D3, shim).
6. **Heuristic recognition** will misclassify unusual designs (sentinel nodes, arrays-as-trees, `unique_ptr` nodes). Fallback to generic graph.
7. **Security:** compiling/running arbitrary code; rlimits are not a sandbox.
8. **Portability:** GDB is weak on macOS/Windows; LLDB backend needed for cross-platform (Milestone 6).
9. **Stack addresses in PoC were ASLR-disabled by GDB**; real run differs, fine since we only use relative identity.

## 6. Plan
- M0: DONE. Architecture approved (GDB-first, `-O0 -g`, step cap; no Clang/LLDB install). PoC v2 (`poc/shim.cpp`, `poc/tracer2.py`)
  validated on the list program: heap writes (`field_changed`), interior pointer (`pp` -> node 0x416060 +8), uninitialized
  pointers (`kind: unresolved`, never drawn as edges), delete (`object_freed`, `dead` -> `freed`) all correct vs. the program's real behavior.
  Known caveat: events are observed *before* the next line runs, so effects of line N appear under line N+1; M2 must re-attribute them.
  Not yet tested: loops at scale, STL, destructors, `new[]`, recursion-heavy trees, speed.
- M1: extension scaffold, webview, compile+run engine, line tracking, variable panel.
- M2: events, snapshots, step back/forward, timeline.
- M3: array, singly list, binary tree adapters. Then M4-M6 as in the brief.

## 7. Questions for you
1. OK to make GDB the first backend (LLDB/Clang not installed, can't test them here)?
2. Should I install Clang/LLDB (`sudo dnf install clang lldb`) for a comparison, or stay GDB-only for now?
3. Accept the step cap and `-O0 -g` forced build as MVP constraints?

---
# Status after implementation (current; supersedes plan sections where they differ)
All milestones M0-M6 are implemented for the **GDB/Linux** backend. See `limitations.md` for what that means.

| Module | Where | Notes |
|---|---|---|
| Engine | `engine/debugger/gdb_tracer.py`, `engine/runtime/shim.cpp` | stepping, heap graph, watchdog, crash/exit events |
| Runner | `extension/src/execution/runner.ts` | compile, driver generation, limits, cancellation; no VS Code imports (unit-testable) |
| Core | `core/events`, `snapshots`, `adapters`, `explain`, `analysis` | pure TS, shared by extension and webview |
| Webview | `webview/src` | React + SVG, consumes `History` + adapters only |

Decisions made during implementation:
- **D9** GDB `to_string` does not capture stop messages: signals and exit codes come from `gdb.events.stop/exited`.
- **D10** The whole trace is parsed once into `History` (keyframe every 32 steps, replay forward). Backward navigation = replay from a keyframe.
- **D11** Adapters run in priority order and *claim* objects (hash > graph > trie > tree > list > array > generic) so nothing is drawn twice.
- **D12** Function/class visualisation uses a generated driver that `#include`s the user file with `main` renamed, so debug info keeps real paths and no source is rewritten.
- **D13** Structure kind comes from field types and self-pointers; names only break ties (prev/next vs left/right, heap/queue/stack) and label scenes.

- **D14** The shim wraps the glibc malloc family, not just `operator new`. It is preloaded through gdb's `exec-wrapper` (`env LD_PRELOAD=... DSV_ALLOC_LOG=...`), never `set environment`: gdb starts the program via `/bin/sh`, and a shim loaded into that shell would claim the log and then disable itself in the exec'd program. A forked child never takes the shim's spin lock (the root-pid check comes first), so a fork while another thread allocates cannot deadlock. Findings and adapters depend only on typed heap objects, not on how they were allocated.

- **D15** C is a first-class target. `runTrace` picks the language from the file extension (`languageOf`): `.c` → `cCompiler` (`gcc`, `-std=cStd`, `extraCFlags`, `-lm`) and a generated driver with `int main(void)`; everything else → C++ as before. Nothing downstream is language specific: the tracer names types with one spelling per type (`tname`: tag name for tagged structs, typedef name for anonymous ones, the `struct` keyword dropped), so `struct Node` / `Node` / `typedef struct {...} Name` compare equal in the adapters. The shim logs `realloc` as one `R old new size` record so the learned type follows the block through in-place and moving reallocs (D14). Static analysis recognises `typedef struct [Tag] {...} Name;` (including `T *a, *b;`), and the editor menus and the driver's statement template (`struct Name obj = {0};`) are language-aware.

Test strategy: every example prints its own final structure; tests assert the *drawn* scene equals the printed output, plus an invariant test
that no drawn edge lacks a corresponding observed pointer at any step of any example.

- **D16** The traced run is wrapped in `bwrap` (`dsv.sandbox: auto`): the program, gdb and the shim run read-only except the work dir, with a private `/tmp`, hidden `$HOME` and no network. The compile step is not wrapped (it needs the user's include paths). Fallback: `unshare -r -n`, then nothing.
- **D17** Trace schema v4 delta-encodes frames in the tracer (`encode_frames`, structural patches `vdiff`) and expands them in `parseTrace`, so everything downstream sees full frames. Smart pointers are normalised to the raw pointer they hold in the same place (`normalizeSmartPointers`).
- **D18** Sub-line stepping: internal breakpoints at the DWARF rows of the executing line, rows read from DWARF with vendored pyelftools (GDB's table drops some and has no columns), budgeted and always falling back to per-line reads; trace schema v5 adds optional `sub` (v4 still loads). See "M9: sub-line stepping" below.

## M9: sub-line stepping (design A implemented, B not built)
**Done (D18).** Lines with several statements are stepped statement by statement. Mechanism: at each normal line arrival the tracer asks `linetable.Table.after(pc, file, line)` for the addresses of the further DWARF rows of that line and arms internal breakpoints there; `step` is interrupted at each hit, the tracer snapshots, writes a record with `sub: k` (dropped when frames and objects equal the previous record) and runs `step` again. Details that matter:
- **Safety of the armed addresses (found when a crash on a one-line `main` showed a spurious `free`).** A row breakpoint must sit on an instruction start, or gdb's `int3` lands inside an instruction and the CPU runs corrupted code (the `0xCC` became the immediate of `mov $0,%edx`, so GCC's never-taken `new`-expression cleanup `operator delete` ran). Two guards: `find_bias` accepts only a page-aligned bias (0 for non-PIE) and refuses an ambiguous one (gdb's table for a one-line program has two rows and a wrong offset fitted them: -58); and `insn_boundaries` (gdb's disassembler over the function, cached) must contain every address before a line is armed, else the line is read whole with a logged reason. The tracer never resumes the program after a fatal signal (checked with gdb's `cont` events; guarded by a SIGSEGV-handler test).
- Rows are read once per run from the program's DWARF line program with pyelftools 0.33, vendored unmodified in `engine/vendor/pyelftools` (public domain; Python >= 3.10; ~17.6k lines, 57 ms for a 104 KB STL binary). It replaced a parser of `objdump --dwarf=decodedline` output: that text layout varies across binutils versions and has no columns. Measured: GDB's `maint info line-table` drops discriminator rows (`a = g(a); b = g(b);` has 1 row there, 3 in DWARF; a one-line loop 2 vs 6) and has no columns. The load bias (PIE) is derived by requiring every row GDB knows to exist in the table. Any failure (pyelftools not importable, no DWARF, mismatch with GDB) disables sub-stepping for the run with a logged reason; the run never fails because of it.
- The breakpoint's `stop()` returns false unless `newest_frame() == frame of the line` (recursion), and once a budget is spent (per line execution / per run), so a runaway line degrades to the per-line read instead of hanging. Contexts form a stack (one per active frame), so a line that calls traced user code keeps its later rows armed while the callee runs; a context is dropped as soon as the next arrival is not inside it. Breakpoints are deleted when a context ends, and in `end()` for every way the run stops (exit, crash, error, stall); `end.subStep.armedAtEnd` is 0 in tests, including exception unwinding out of a line and `exit()` mid-line.
- Only lines with >= 2 contiguous rows are armed; single-row lines behave exactly as before. Loop-header lines (source text is only a `for`/`while` header, comments stripped; see `is_loop_header`) are not armed: measured on a 300-node list build + 3 traversal loops, headers produced 1004 of 1058 sub-stops. Stops that change nothing are dropped (still counted against the budgets); a line whose stops were all dropped in 8 consecutive executions is disarmed for the rest of the run (`DISARM_AFTER`), which brought the benchmark's dropped stops from 318 to 26 and kept a later swap split even with a run budget of 200.
- Not x86-64 specific. Only x86-64 is tested; elsewhere it logs "not verified" and stays on.
**Not built (design B).** `nexti` with store detection would split writes inside a single statement (`a = b = c = 5`; measured 3 stores / 5 instructions, ~1.1 ms per instruction). It is per-architecture (x86-64 AT&T last-operand heuristic), so if built it is gated to x86-64. See `docs/limitations.md` for what is not split.

**Benchmark (motivation for M13, incremental snapshots).** Program: build a 300-node linked list, three traversal loops (300, 300, 100 iterations), a one-line `while` delete loop, one one-line swap (Fedora, GCC 16.2.1, GDB 18.1; wall time includes compile and the bwrap start):
| | trace time | visible stops | sub-steps used (of 5000) |
|---|---|---|---|
| sub-stepping off | 38-43 s | 2914 | 0 |
| on, loop headers armed (before the header rule) | 68 s | 3972 | 1058 shown + 318 dropped |
| on, with the header rule | 45 s | 2968 | 54 shown + 318 dropped |
| on, with the header rule and adaptive disarm | 40 s | 2968 | 54 shown + 26 dropped (a run budget of 200 still splits the swap) |
**M13: incremental snapshots (done).** Heap objects are read by a LIFO worklist instead of recursion: a pointer to an object is *discovered* while a value is read and the object is read afterwards, in the same depth-first pre-order as the old recursive walk (object order, events and scenes are unchanged; `MAX_OBJECTS` is checked when an object is read, as before). Each parsed object is cached with its raw bytes (all LIVE blocks <= 1 MiB are read in a few contiguous spans per stop). At the next stop it is reused when its bytes are equal and no block it points into (or its own block) changed allocation status since (the shim log's `A`/`R`/`F` ranges); `make_shared` registration clears the cache. An object whose rendering reads other memory (a `char*`'s text, STL containers, `std::vector`, `std::string`, smart pointers, references, iterators) is never cached. `diff` skips an object that is the same cached entry as at the previous stop. Checked: the traces of all examples are byte-identical with the old engine (3 STL examples differ only in uninitialised values that also differ between two runs of the old engine), and `tests/incremental.test.ts` compares cached and uncached (`DSV_NO_CACHE=1`) traces. Benchmarks (same program shape, identical traces): 300 nodes (~2500 stops) 16.2 s -> 4.5 s; 1000 nodes (7408 stops) 215.6 s -> 23.3 s. **Unchanged-heap reuse (later):** `snapshot()` now reads all locals/globals first, collecting the objects each points at (reading a value never depends on the objects read so far), then reads the objects in the same order. When no allocation changed, every heap span's bytes are equal, the ordered roots (address, type) are the same and the previous table had only cacheable objects, the previous object table *is* the answer and is reused as the same dict (`diff` then skips the objects). The span layout is kept until allocations change and only changed spans are re-sliced. A traversal loop that only moves a local pointer no longer visits every object. 1000 nodes 21.6 s -> 14.7 s, 300 nodes 5.0 s -> 4.3 s, identical traces.

(M13 prep, measured later: `find_alloc` scanned every allocation ever made for each pointer at each stop, ~45% of the traced time in a profile; an exact-block-start fast path cut this benchmark from ~35 s to ~22 s with identical heap content. The rest is per-stop re-reading of every live object, which M13 removes.) Baseline cost is ~13-15 ms per stop, and a sub-stop costs the same ~18 ms as any stop, because `snapshot()` re-reads every live heap object (and every local) on every stop; the list grows to 300 objects, so a stop late in the run is dearer than an early one. Sub-stepping multiplies the stop count, so it multiplies this cost; cutting the per-stop cost (M13) benefits both. The 318 dropped stops come from body lines that have two rows with nothing changed at the second (`sum += c->val;`, one per iteration): they cost a snapshot each and count against the budgets (`subStep.droppedByLine`).

