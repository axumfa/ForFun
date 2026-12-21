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

## M9: sub-line stepping (design A implemented; design B not needed)
**Done (D18).** Lines with several statements are stepped statement by statement. Mechanism: at each normal line arrival the tracer asks `linetable.Table.after(pc, file, line)` for the addresses of the further DWARF rows of that line and arms internal breakpoints there; `step` is interrupted at each hit, the tracer snapshots, writes a record with `sub: k` (dropped when frames and objects equal the previous record) and runs `step` again. Details that matter:
- **Safety of the armed addresses (found when a crash on a one-line `main` showed a spurious `free`).** A row breakpoint must sit on an instruction start, or gdb's `int3` lands inside an instruction and the CPU runs corrupted code (the `0xCC` became the immediate of `mov $0,%edx`, so GCC's never-taken `new`-expression cleanup `operator delete` ran). Two guards: `find_bias` accepts only a page-aligned bias (0 for non-PIE) and refuses an ambiguous one (gdb's table for a one-line program has two rows and a wrong offset fitted them: -58); and `insn_boundaries` (gdb's disassembler over the function, cached) must contain every address before a line is armed, else the line is read whole with a logged reason. The tracer never resumes the program after a fatal signal (checked with gdb's `cont` events; guarded by a SIGSEGV-handler test).
- Rows are read once per run from the program's DWARF line program with pyelftools 0.33, vendored unmodified in `engine/vendor/pyelftools` (public domain; Python >= 3.10; ~17.6k lines, 57 ms for a 104 KB STL binary). It replaced a parser of `objdump --dwarf=decodedline` output: that text layout varies across binutils versions and has no columns. Measured: GDB's `maint info line-table` drops discriminator rows (`a = g(a); b = g(b);` has 1 row there, 3 in DWARF; a one-line loop 2 vs 6) and has no columns. The load bias (PIE) is derived by requiring every row GDB knows to exist in the table. Any failure (pyelftools not importable, no DWARF, mismatch with GDB) disables sub-stepping for the run with a logged reason; the run never fails because of it.
- The breakpoint's `stop()` returns false unless `newest_frame() == frame of the line` (recursion), and once a budget is spent (per line execution / per run), so a runaway line degrades to the per-line read instead of hanging. Contexts form a stack (one per active frame), so a line that calls traced user code keeps its later rows armed while the callee runs; a context is dropped as soon as the next arrival is not inside it. Breakpoints are deleted when a context ends, and in `end()` for every way the run stops (exit, crash, error, stall); `end.subStep.armedAtEnd` is 0 in tests, including exception unwinding out of a line and `exit()` mid-line.
- Only lines with >= 2 contiguous rows are armed; single-row lines behave exactly as before. Loop-header lines (source text is only a `for`/`while` header, comments stripped; see `is_loop_header`) are not armed: measured on a 300-node list build + 3 traversal loops, headers produced 1004 of 1058 sub-stops. Stops that change nothing are dropped (still counted against the budgets); a line whose stops were all dropped in 8 consecutive executions is disarmed for the rest of the run (`DISARM_AFTER`), which brought the benchmark's dropped stops from 318 to 26 and kept a later swap split even with a run budget of 200.
- Not x86-64 specific. Only x86-64 is tested; elsewhere it logs "not verified" and stays on.
**Design B (instruction stepping with store detection): not needed, not built.** It was planned for several writes inside one statement (`a = b = c = 5`), on the assumption that such a statement has one line row; that came from GDB's `maint info line-table`, which drops rows. The DWARF line program read by `linetable.py` has a statement row per assignment operator (GCC 16: `a = b = c = 5` has rows at columns 13, 9, 5; `p->a = p->b = 0` 3 rows; `arr[i++] = 7` and `x += y++` 2 rows each; `head = tail = new Node{...}` one per assignment), so design A's row breakpoints already split them in evaluation order; `tests/substep.test.ts` ("writes inside one statement") checks it on every CI toolchain (GCC 15, 11). What stays one stop is one assignment that the CPU performs as several stores (struct copy, field initialisers of a `new T{...}`); splitting those would show half-copied structs, so it is not wanted. Measured cost had B been built: ~1.1 ms per instruction plus a snapshot per store, x86-64 only (AT&T last-operand heuristic).

**Benchmark (motivation for M13, incremental snapshots).** Program: build a 300-node linked list, three traversal loops (300, 300, 100 iterations), a one-line `while` delete loop, one one-line swap (Fedora, GCC 16.2.1, GDB 18.1; wall time includes compile and the bwrap start):
| | trace time | visible stops | sub-steps used (of 5000) |
|---|---|---|---|
| sub-stepping off | 38-43 s | 2914 | 0 |
| on, loop headers armed (before the header rule) | 68 s | 3972 | 1058 shown + 318 dropped |
| on, with the header rule | 45 s | 2968 | 54 shown + 318 dropped |
| on, with the header rule and adaptive disarm | 40 s | 2968 | 54 shown + 26 dropped (a run budget of 200 still splits the swap) |
**M13: incremental snapshots (done).** Heap objects are read by a LIFO worklist instead of recursion: a pointer to an object is *discovered* while a value is read and the object is read afterwards, in the same depth-first pre-order as the old recursive walk (object order, events and scenes are unchanged; `MAX_OBJECTS` is checked when an object is read, as before). Each parsed object is cached with its raw bytes (all LIVE blocks <= 1 MiB are read in a few contiguous spans per stop). At the next stop it is reused when its bytes are equal and no block it points into (or its own block) changed allocation status since (the shim log's `A`/`R`/`F` ranges); `make_shared` registration clears the cache. An object whose rendering reads other memory (a `char*`'s text, STL containers, `std::vector`, `std::string`, smart pointers, references, iterators) is never cached. `diff` skips an object that is the same cached entry as at the previous stop. Checked: the traces of all examples are byte-identical with the old engine (3 STL examples differ only in uninitialised values that also differ between two runs of the old engine), and `tests/incremental.test.ts` compares cached and uncached (`DSV_NO_CACHE=1`) traces. Benchmarks (same program shape, identical traces): 300 nodes (~2500 stops) 16.2 s -> 4.5 s; 1000 nodes (7408 stops) 215.6 s -> 23.3 s. **Unchanged-heap reuse (later):** `snapshot()` now reads all locals/globals first, collecting the objects each points at (reading a value never depends on the objects read so far), then reads the objects in the same order. When no allocation changed, every heap span's bytes are equal, the ordered roots (address, type) are the same and the previous table had only cacheable objects, the previous object table *is* the answer and is reused as the same dict (`diff` then skips the objects). The span layout is kept until allocations change and only changed spans are re-sliced. A traversal loop that only moves a local pointer no longer visits every object. 1000 nodes 21.6 s -> 14.7 s, 300 nodes 5.0 s -> 4.3 s, identical traces. **Heap-changed stops without a walk (later).** Measured before: at 1000 nodes a stop whose heap changed visited ~500 objects on average (5.85 M visits in 11335 snapshots, ~60% of the tracer's own time), and even the reuse above rarely applied, because a loop's `p` is read first (an inner-block local) and starts the walk, so the roots differ at every iteration. Now, when no allocation changed and the previous table was fully cacheable:
- `load_mem` reports which blocks' bytes changed: a changed span is compared in 4 KiB, then 256-byte pieces, and every block overlapping a differing piece is re-sliced (blocks found by bisection over block starts with a running maximum of block ends, so nested `make_shared` blocks are not missed). A superset is fine: an unchanged block is a cache hit.
- The table a full walk would build is the previous one with those blocks re-read (`patch_table`), when it would hold the same objects with the same types: either the walk order itself is unchanged (`roots_compatible`: the roots up to the first difference are the same and every object the later roots point at was already found by the earlier ones) or `same_mapping` holds (every object a root points at is already in the table as the cached entry read with that type, no object was reached by pointers of two different types in the last walk, the table is below `MAX_OBJECTS`). Each re-read object must still be cacheable and point at the same objects, or (a relink such as `tail->next = n`, only with `same_mapping`) only at objects already in the table with matching types; an object that lost its last incoming pointer stays, as the leftover pass would keep it.
- The order of a patched table is the last walk's; events follow it, so when the order may differ (not `roots_compatible`, or after a relink) at most one object may change at the stop, else the stop walks. Nothing changed in the heap: the previous table is reused under the same conditions.
- Full walks are cheaper too: cache hits are handled inline in `drain`, and the LIVE/FREED block lists used for leftovers and freed ghosts are rebuilt only when the allocation table changed (they iterated every allocation ever made at every stop).
The end record's `snapshots: {reused, patched, walked}` counts the three cases. Checked: traces of all examples and of six edge programs (in-place writes, swaps, relinks, unlinked leftovers, a 1.2 MB block, heap arrays of ints, pointers and structs, unions, char arrays and `char*`, `make_shared`, `realloc`, recursion with roots into subtrees, block locals going out of scope) are byte-identical with the previous engine, except the three STL examples whose uninitialised values also differ between two runs of the same engine; `tests/incremental.test.ts` compares heap events (in order) and the heap at every step with `DSV_NO_CACHE=1`, which takes neither shortcut. Benchmark (build a list by appending, an in-place pass, N/4 BST inserts, delete the list; identical traces): 300 nodes 12.3 s -> 7.4 s, 1000 nodes 29.2 s -> 22.0 s, 2000 nodes 73.4 s -> 45.1 s; at 2000 nodes 2503 of ~18300 stops still walk (those that allocate or free).

**Allocation stops without a walk (later).** A stop whose allocation table changed walked every reachable object (all cache hits) and rebuilt the span layout and the LIVE/FREED lists; with a 2000-node list that was ~4400 walks per run. Now, when the change came from plain `A`/`F` shim lines only (no `realloc`, no `make_shared` child, no double free, no block with nested children) and the previous table was fully cacheable, `patch_alloc` builds the table a full walk would build from the previous one:
- re-read: objects of the table whose bytes changed (`load_mem` reports these also when the span layout changed) or whose cache entry was dropped (a pointer into a block whose status changed), each with the type it had; then every LIVE block the roots or those objects point at that is not an unchanged entry of the table (the new block of `n = new Node`), with the pointer's type. Every other object is an unchanged cached entry whose children are unchanged entries too (a child that changed status would have dropped it).
- exact only when every object is read with one type (each pointer to an object has the type of that object's entry), every re-read object is cacheable, and the table stays below `MAX_OBJECTS`. A block that ends LIVE and unreached is left out (`A` forgets its learned type); one that ends FREED gets its ghost entry when its type is known.
- the table keeps the previous order with new keys last, which a full walk's may not match: at most one entry may change value at the stop (a pushed node, a deleted node), else the stop walks, and `roots_compatible` is off until the next full walk.
- `invalidate` no longer scans every cached object: an index from 64-byte granules to the cached objects that lie in them or point into them gives the candidates (a range wider than the index falls back to the scan).
- the span layout is updated, not rebuilt, for plain `A`/`F` lines (`relayout`): a freed block leaves its span (whose range stays; an emptied span is dropped), a new block joins the span it lies in or next to (or starts its own); a span whose range changed is compared with its last bytes over the common range, and a block new in the layout is always re-sliced (a reused address may hold the same bytes). Spans with nested blocks, a new block overlapping a neighbour, `realloc` and `make_shared` registration rebuild the layout as before. (Rebuilding sorted every allocation ever made and re-sliced every block at each such stop: after the walks were gone, it was half of the tracer's own time at 2000 nodes.)
The end record counts these stops as `snapshots.allocPatched`. `tests/incremental.test.ts` compares heap events and the heap at every step with `DSV_NO_CACHE=1` for pushes, deletes, a reused address, a block freed while still pointed to, `realloc`, a pointer of another type and a `malloc` that is never typed. Benchmark (push N nodes at the head, an in-place pass, 250 BST inserts, delete the list; identical traces): 300 nodes 18.4 s -> 17.8 s, 1000 nodes 28.3 s -> 22.7 s, 2000 nodes 49.6 s -> 33.5 s; full walks at 2000 nodes 4363 -> 252 per run. Traces of all examples are byte-identical with the previous engine except the five whose uninitialised values also differ between two runs of the previous engine. **Smaller per-stop costs (later).** `find_alloc`'s slow path (a pointer that is not the start of a LIVE block, e.g. `d` right after `delete d`) scanned every allocation ever made; it now bisects a sorted index of block starts and checks only blocks that can contain the address (start > address - largest block size), with the scan's tie-break kept (smallest size, then insertion order). `diff` visited every entry of a changed table; after a patch it visits only the patched keys (a `patch_table` result with one changed key, any `patch_alloc` result: at most one of its keys makes events). Profile at 2000 nodes: `find_alloc` 3.8 s -> 0.2 s, `diff` 3.2 s -> 0.5 s; wall time changes within run-to-run noise (about 5-10%). Identical traces. What remains per stop is GDB itself: `step` (about half the run) and reading locals (`Symbol.value`).

(M13 prep, measured later: `find_alloc` scanned every allocation ever made for each pointer at each stop, ~45% of the traced time in a profile; an exact-block-start fast path cut this benchmark from ~35 s to ~22 s with identical heap content. The rest is per-stop re-reading of every live object, which M13 removes.) Baseline cost is ~13-15 ms per stop, and a sub-stop costs the same ~18 ms as any stop, because `snapshot()` re-reads every live heap object (and every local) on every stop; the list grows to 300 objects, so a stop late in the run is dearer than an early one. Sub-stepping multiplies the stop count, so it multiplies this cost; cutting the per-stop cost (M13) benefits both. The 318 dropped stops come from body lines that have two rows with nothing changed at the second (`sum += c->val;`, one per iteration): they cost a snapshot each and count against the budgets (`subStep.droppedByLine`).

