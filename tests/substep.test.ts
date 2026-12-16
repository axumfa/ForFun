import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { runTrace, type RunnerConfig } from "../extension/src/execution/runner.ts";
import { parseTrace } from "../core/events/types.ts";
import { History } from "../core/snapshots/history.ts";
import type { Step, Value } from "../core/events/types.ts";
import { cfg, root } from "./helpers.ts";
import { statementRange } from "../core/explain/columns.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-sub-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let k = 0;
const trace = async (code: string, over: Partial<RunnerConfig> = {}) => {
  const f = path.join(tmp, `p${k++}.cpp`); fs.writeFileSync(f, code);
  return runTrace(f, { ...cfg, ...over });
};
const loc = (s: Step, name: string): Value | undefined => s.frames[0]!.locals[name];
const onLine = (steps: Step[], text: string, code: string) => { const ln = code.split("\n").findIndex((t) => t.includes(text)) + 1; return steps.filter((s) => s.file === "main" && s.line === ln); };

const SWAP = `int main() {
  int a = 1, b = 2, tmp = 0;
  tmp = a; a = b; b = tmp;
  return a + b + tmp;
}
`;

test("one-line swap: three stops, each showing the state after one more statement", async () => {
  const r = await trace(SWAP);
  const st = onLine(r.trace.steps, "tmp = a; a = b", SWAP);
  assert.deepEqual(st.map((s) => s.sub), [undefined, 1, 2]);
  assert.deepEqual(st.map((s) => [loc(s, "a"), loc(s, "b"), loc(s, "tmp")]), [[1, 2, 0], [1, 2, 1], [2, 2, 1]]);
  const next = r.trace.steps.find((s) => s.step === st[2]!.step + 1)!;            // the line after: b = tmp has run
  assert.deepEqual([loc(next, "a"), loc(next, "b"), loc(next, "tmp")], [2, 1, 1]);
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
  assert.equal(r.trace.end?.subStep?.enabled, true);
});

test("sub-stepping off (dsv.subSteps=false): one step per line, no `sub`", async () => {
  const r = await trace(SWAP, { subSteps: false });
  assert.equal(onLine(r.trace.steps, "tmp = a; a = b", SWAP).length, 1);
  assert.ok(r.trace.steps.every((s) => s.sub === undefined));
});

test("a line with calls: stops after each call returns; the callee's own lines are still traced", async () => {
  const code = `int g(int x) { return x + 1; }
int main() {
  int a = 1, b = 10, t = 0;
  a = g(a); b = g(b); t = a + b;
  return t;
}
`;
  const r = await trace(code);
  const subs = r.trace.steps.filter((s) => s.fn === "main" && s.sub !== undefined && s.line === 4);
  assert.deepEqual(subs.map((s) => [s.sub, loc(s, "a"), loc(s, "b"), loc(s, "t")]), [[1, 2, 10, 0], [2, 2, 11, 0]]);
  assert.ok(r.trace.steps.filter((s) => s.fn === "g").length >= 2);
});

test("one-line loop: stops per iteration, loop-condition stops with no change are dropped", async () => {
  const code = `int main() {
  int a = 0, b = 0;
  for (int i = 0; i < 3; i++) { a += i + 1; b += a; }
  return a + b;
}
`;
  const r = await trace(code);
  const st = onLine(r.trace.steps, "for (int i", code);
  const seq = st.map((s) => `${loc(s, "i")}:${loc(s, "a")}:${loc(s, "b")}`);
  // The arrival stop shows `i` before `int i = 0` ran: uninitialised stack memory, whatever the stack layout left there (0 on some toolchains, 32767 on
  // ubuntu-latest once the environment grew). If it was 0, the init stop changed nothing and was dropped; otherwise the init stop is shown. Start at i == 0.
  const from = seq.indexOf("0:0:0");
  assert.ok(from === 0 || (from === 1 && !seq[0]!.startsWith("0:")), `only an uninitialised arrival stop may come first: ${seq.slice(0, 3)}`);
  assert.deepEqual(seq.slice(from, from + 5), ["0:0:0", "0:1:0", "0:1:1", "1:1:1", "1:3:1"]);
  assert.ok(st.length > 6);
  assert.ok((r.trace.end?.subStep?.dropped ?? 0) > 0);
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
});

test("INVARIANT: no sub stop repeats the state of the step before it", async () => {
  const r = await trace(SWAP);
  const s = r.trace.steps;
  for (let i = 1; i < s.length; i++) if (s[i]!.sub !== undefined) assert.notDeepEqual(s[i]!.frames, s[i - 1]!.frames);
});

test("budget per line: a line over it is read whole from then on (truncated), the run still finishes with the same result", async () => {
  const code = `int main() {
  int a = 0, b = 0;
  for (int i = 0; i < 50; i++) { a += i; b += a; }
  return a > 0 ? 0 : 1;
}
`;
  const full = await trace(code, { maxSubStepsPerLine: 100000 }), cut = await trace(code, { maxSubStepsPerLine: 6 });
  const st = onLine(cut.trace.steps, "for (int i", code);
  const shown = st.filter((s) => s.sub !== undefined).length;
  assert.ok(shown >= 1 && shown <= 6, `shown ${shown}`);                  // stops that changed nothing count against the budget but are not shown
  assert.equal(cut.trace.end?.subStep?.truncatedLines, 1);
  assert.deepEqual(cut.trace.end?.subStep?.truncated, [["main", 3]]);
  assert.equal(cut.trace.end?.reason, "exited"); assert.equal(full.trace.end?.reason, "exited");
  assert.ok(cut.trace.steps.length < full.trace.steps.length);
  const last = (t: typeof full) => t.trace.steps.at(-1)!.frames[0]!.locals;
  assert.equal(JSON.stringify(last(cut)), JSON.stringify(last(full)));
  assert.equal(cut.trace.end?.subStep?.armedAtEnd, 0);
  const marks = cut.trace.steps.filter((s) => s.subCut);                                   // the cut is visible on exactly one stop, the one that shows the rest whole
  assert.equal(marks.length, 1); assert.deepEqual(marks[0]!.subCut, { why: "line", limit: 6, line: 3 });
  assert.equal(marks[0]!.sub, undefined);
  assert.ok(full.trace.steps.every((s) => !s.subCut));
});

test("budget per run: once spent, lines are read whole", async () => {
  const r = await trace(SWAP, { maxSubStepsPerRun: 1 });
  assert.equal(r.trace.end?.subStep?.budgetExceeded, true);
  assert.equal(r.trace.steps.filter((s) => s.sub !== undefined).length, 1);
  assert.equal(r.trace.end?.reason, "exited");
  const marks = r.trace.steps.filter((s) => s.subCut);
  assert.equal(marks.length, 1); assert.deepEqual(marks[0]!.subCut, { why: "run", limit: 1 });
});

test("recursion: only the frame that owns the line is sub-stepped", async () => {
  const code = `int f(int n) {
  int x = 0, y = 0;
  x = n; y = x + 1; if (n > 0) f(n - 1);
  return y;
}
int main() { f(2); return 0; }
`;
  const r = await trace(code);
  assert.equal(r.trace.end?.reason, "exited");
  for (const s of r.trace.steps.filter((s) => s.fn === "f" && s.sub !== undefined && s.line === 3)) {
    const n = loc(s, "n") as number, x = loc(s, "x") as number;
    assert.equal(x, n);                                         // the sub stop belongs to the frame it reports: x was just set from this frame's n
  }
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
});

test("exception unwinding out of a sub-stepped line removes the row breakpoints", async () => {
  const code = `#include <stdexcept>
int h(int v) { if (v > 0) throw std::runtime_error("x"); return v; }
int main() {
  int a = 0, b = 0;
  try { a = 1; b = h(a); a = 2; } catch (const std::exception&) { b = -1; }
  a = 5; b = 6;
  return 0;
}
`;
  const r = await trace(code);
  assert.equal(r.trace.end?.reason, "exited");
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
  const last = r.trace.steps.find((s) => s.line === 7 && s.file === "main")!;
  assert.deepEqual([loc(last, "a"), loc(last, "b")], [5, 6]);
  assert.ok(r.trace.steps.some((s) => s.line === 6 && s.sub !== undefined));      // sub-stepping went on working after the unwinding
});

test("exception caught in user code: the trace continues into the handler and after it (toolchains where gdb cannot follow a throw included)", async () => {
  const code = `#include <stdexcept>
int h(int v) { if (v > 0) throw std::runtime_error("x"); return v; }
int main() {
  int a = 0, b = 0;
  try { b = h(1); a = 2; } catch (const std::exception&) {
    b = -1;
  }
  a = 5;
  return 0;
}
`;
  for (const over of [{}, { subSteps: false }]) {
    const r = await trace(code, over);
    const lines = r.trace.steps.filter((s) => s.file === "main" && s.fn === "main").map((s) => s.line);
    assert.ok(lines.includes(6), "handler body reached: " + lines.join(","));
    assert.ok(lines.includes(8), "line after the try block reached: " + lines.join(","));
    const last = r.trace.steps.find((s) => s.line === 8 && s.fn === "main")!;
    assert.equal(loc(last, "b"), -1);
    assert.equal(r.trace.end?.reason, "exited");
  }
});

test("exception thrown and caught entirely inside a call that is stepped over: no extra stops", async () => {
  const inc = path.join(tmp, "quiet.h");
  fs.writeFileSync(inc, `inline int quiet(bool boom) {\n  try { if (boom) throw 1; return 0; } catch (int) { return 7; }\n}\n`);
  const prog = (boom: string) => `#include "quiet.h"\nint main() {\n  int v = quiet(${boom});\n  int w = v + 1;\n  return w > 0 ? 0 : 1;\n}\n`;
  const lines = async (code: string) => (await trace(code)).trace.steps.filter((s) => s.file === "main").map((s) => s.line);
  const withThrow = await lines(prog("true")), control = await lines(prog("false"));
  assert.deepEqual(withThrow, control);
  const r = await trace(prog("true"));
  assert.equal(r.trace.end?.reason, "exited");
  assert.equal(loc(r.trace.steps.find((s) => s.line === 4)!, "v"), 7);
});

test("without the handler breakpoint (a gdb that cannot follow throws, like Ubuntu's) the run still ends cleanly with no breakpoints left", async () => {
  const code = `#include <stdexcept>
int h(int v) { if (v > 0) throw std::runtime_error("x"); return v; }
int main() {
  int a = 0;
  try { a = h(1); } catch (const std::exception&) { a = -1; }
  return 0;
}
`;
  process.env.DSV_NO_CATCH_BP = "1";
  try {
    const r = await trace(code);
    assert.equal(r.trace.end?.reason, "exited"); assert.equal(r.trace.end?.exitCode, 0);
    assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
    assert.ok(r.trace.steps.length >= 3);
  } finally { delete process.env.DSV_NO_CATCH_BP; }
});

test("program exit in the middle of a multi-statement line removes the row breakpoints", async () => {
  const code = `#include <cstdlib>
int main() {
  int a = 0, b = 0;
  a = 1; b = 2; exit(a + b - 3);
  return 1;
}
`;
  const r = await trace(code);
  assert.equal(r.trace.end?.reason, "exited"); assert.equal(r.trace.end?.exitCode, 0);
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
});

test("rows that cannot be read (not an ELF file) -> lines are read whole, the reason is in the end record, the run does not fail", async () => {
  const bad = path.join(tmp, "not-an-elf"); fs.writeFileSync(bad, "plain text");
  process.env.DSV_LINETABLE_FILE = bad;
  try {
    const r = await trace(SWAP);
    assert.equal(r.trace.end?.reason, "exited");
    assert.ok(r.trace.steps.every((s) => s.sub === undefined));
    assert.equal(r.trace.end?.subStep?.enabled, false);
    assert.match(r.trace.end?.subStep?.note ?? "", /cannot read DWARF line table/);
  } finally { delete process.env.DSV_LINETABLE_FILE; }
});

test("schema: v4 traces (no `sub`, no `subStep`) load without migration; v5 fields are optional; other versions are rejected", () => {
  const v4 = [
    `{"kind":"step","schema":4,"step":0,"fn":"main","file":"main","line":2,"depth":1,"frames":[{"fn":"main","file":"main","line":2,"locals":{"a":1}}],"events":[]}`,
    `{"kind":"step","schema":4,"step":1,"fn":"main","file":"main","line":3,"depth":1,"frames":[{"fn":"main","file":"main","line":3,"d":1,"locals":{"a":2}}],"events":[]}`,
    `{"kind":"end","schema":4,"reason":"exited","exitCode":0}`].join("\n");
  const t = parseTrace(v4);
  assert.equal(t.steps.length, 2); assert.equal(t.steps[1]!.sub, undefined); assert.equal(t.steps[1]!.frames[0]!.locals.a, 2); assert.equal(t.end?.subStep, undefined);
  assert.throws(() => parseTrace(v4.replace(/"schema":4/g, '"schema":3')), /unsupported schema/);
  assert.equal(parseTrace(v4.replace(/"schema":4/g, '"schema":6')).steps.length, 2, "v6 (other user files as file keys) is additive: a v4/v5-shaped trace is valid v6");
  assert.throws(() => parseTrace(v4.replace(/"schema":4/g, '"schema":7')), /unsupported schema/);
});

// --- the DWARF line-row reader (engine/debugger/linetable.py, vendored pyelftools) on a binary compiled here ---
const ROWSRC = `int g(int x) { return x + 1; }
int main() {
  int a = 1, b = 2, tmp = 0;
  tmp = a; a = b; b = tmp;
  int c = (a = 5, b = 6, a + b);
  a = g(a); b = g(b); tmp = a + b;
  for (int i = 0; i < 3; i++) { a += i; b += a; }
  return c + tmp;
}
`;
const rowsOf = (bin: string, base: string) => JSON.parse(execFileSync("python3", ["-I", path.join(root, "engine/debugger/linetable.py"), "rows", bin, base], { encoding: "utf8" }));
test("line-row reader: one row per statement with its column, incl. rows GDB's own line table drops", () => {
  const src = path.join(tmp, "rows.cpp"); fs.writeFileSync(src, ROWSRC);
  const bin = path.join(tmp, "rows.out"); execFileSync("g++", ["-O0", "-g", "-fno-inline", "-o", bin, src]);
  const { lines } = rowsOf(bin, "rows.cpp") as { lines: Record<string, [number, number, number][]> };
  assert.equal(lines["4"]!.length, 3);                                           // the swap: 3 statements
  assert.ok(lines["4"]!.every(([, col]) => col > 0));
  assert.equal(new Set(lines["4"]!.map((r) => r[0])).size, 3);
  assert.equal(lines["6"]!.length, 3);                                           // calls: GDB's own table has 1 row for this line
  assert.ok(lines["7"]!.length >= 5);                                            // one-line loop
  assert.equal(lines["8"]!.length, 1);                                           // single-row line
  const cols = lines["4"]!.map((r) => r[1]);
  assert.deepEqual(cols, [...cols].sort((x, y) => x - y));                       // columns rise along the line
});
test("line-row reader: a file that is not an ELF binary is an error, never a partial table", () => {
  const f = path.join(tmp, "junk"); fs.writeFileSync(f, "not elf");
  assert.match(rowsOf(f, "x").error, /cannot read DWARF line table/);
  assert.match(rowsOf(path.join(tmp, "rows.cpp"), "x").error, /cannot read DWARF line table/);
});

// --- loop headers whose body is on other lines are not sub-stepped (their stops only repeat the body's first state) ---
const subsOn = (steps: Step[], text: string, code: string) => onLine(steps, text, code).filter((s) => s.sub !== undefined);
const hdr = (src: string) => JSON.parse(execFileSync("python3", ["-I", path.join(root, "engine/debugger/linetable.py"), "header", src], { encoding: "utf8" })).header as boolean;

test("loop-header rule on source text: comments are ignored, one-line loops are not headers", () => {
  assert.equal(hdr("  for (int i = 0; i < n; i++) {"), true);
  assert.equal(hdr("  while (c != nullptr)"), true);
  assert.equal(hdr("  for (int i = 0;   // { not a body"), true);                // split header, comment holds a brace
  assert.equal(hdr("      i < n; i++) {"), true);                                // continuation line of a split header
  assert.equal(hdr("  for (auto x : v) /* { */ {"), true);
  assert.equal(hdr("  for (int i = 0; i < n; i++) // { a += i; }"), true);       // the "body" is a comment
  assert.equal(hdr("  for (int i = 0; i < 3; i++) { a += i; b += a; }"), false);
  assert.equal(hdr("  while (c) { x++; }"), false);
  assert.equal(hdr("  for (;;) x++;"), false);
  assert.equal(hdr("  } while (c);"), false);
  assert.equal(hdr("  tmp = a; a = b; b = tmp;"), false);
});

const LOOPS = `int main() {
  int sum = 0, k = 0, j = 0, m = 0;
  for (int i = 0; i < 4; i++) {
    sum += i;
  }
  while (k < 4)
  {
    k++;
  }
  for (j = 0;
       j < 4; j++) {
    sum += j;
  }
  for (int i = 0; i < 4; i++) { // { trailing comment with a brace
    m += i;
  }
  int a = 1, b = 2, t = 0;
  t = a; a = b; b = t;
  return sum + k + m + (a - b) * 0 > 0 ? 0 : 1;
}
`;
test("header-only for/while (also split over lines, with a `{` in a trailing comment) have no sub-stops; the later swap has 2", async () => {
  const r = await trace(LOOPS);
  const lines = LOOPS.split("\n");
  const headers = ["for (int i = 0; i < 4; i++) {", "while (k < 4)", "for (j = 0;", "j < 4; j++) {", "i++) { // {"].map((t) => lines.findIndex((x) => x.includes(t)) + 1);
  assert.ok(headers.every((n) => n > 0));
  for (const n of headers) assert.equal(r.trace.steps.filter((s) => s.line === n && s.sub !== undefined).length, 0, "header line " + n);
  assert.equal(subsOn(r.trace.steps, "t = a; a = b", LOOPS).length, 2);
});

test("a header-only loop does not eat the run budget: the swap after 2000 iterations is still split", async () => {
  const code = `int main() {
  int s = 0;
  for (int i = 0; i < 2000; i++) {
    s++;
  }
  int a = 1, b = 2, t = 0;
  t = a; a = b; b = t;
  return s > 0 ? 0 : 1;
}
`;
  const r = await trace(code, { maxSubStepsPerRun: 50 });
  assert.equal(r.trace.end?.subStep?.budgetExceeded, false);
  assert.equal(subsOn(r.trace.steps, "t = a; a = b", code).length, 2);
});

test("adaptive disarm: a line whose stops were all dropped as unchanged for 8 executions in a row is not armed again; the budget then still reaches a later swap", async () => {
  const code = `int main() {
  long s = 0;
  for (int i = 0; i < 40; i++) {
    s += i;
  }
  int a = 1, b = 2, t = 0;
  t = a; a = b; b = t;
  return s > 0 ? 0 : 1;
}
`;
  const r = await trace(code, { maxSubStepsPerRun: 14 });
  const ss = r.trace.end!.subStep!;
  assert.deepEqual(ss.disarmedLines, [["main", 4]]);
  assert.deepEqual(ss.droppedByLine![0], [4, 8]);                                  // exactly the 8 executions it took to learn, not 40: never armed again
  assert.equal(ss.budgetExceeded, false);
  assert.equal(subsOn(r.trace.steps, "t = a; a = b", code).length, 2);              // 14 - 8 left for the later swap (+ the declaration line)
});

test("columns: every stop of a split line carries the column of the statement about to run; single-row lines carry none", async () => {
  const r = await trace(SWAP);
  const text = SWAP.split("\n")[2]!;
  const st = onLine(r.trace.steps, "tmp = a; a = b", SWAP);
  const shown = st.map((s) => { const g = statementRange(text, s.col); return g && text.slice(g[0], g[1]); });
  assert.deepEqual(shown, ["tmp = a;", "a = b;", "b = tmp;"]);
  const ret = r.trace.steps.find((s) => s.line === 5 && s.file === "main")!;            // the closing `}` has a single row
  assert.equal(ret.col, undefined);
});

// Writes inside ONE statement (the case "design B", instruction stepping, was meant for): GCC emits a statement row per assignment
// operator, so the row breakpoints already split them, in source order. Measured on GCC 16 before writing this test; it pins that
// down on every CI toolchain (GCC 15 and 11). A struct copy or a `new` with field initialisers is one assignment: one stop.
test("writes inside one statement: chained and nested assignments are split per assignment, in evaluation order", async () => {
  const code = `struct Node { int val; Node* next; };
struct P { int a, b; };
int main() {
  int a = 0, b = 0, c = 0, i = 0, x = 1, y = 2;
  int arr[2] = {0, 0};
  P* p = new P{1, 2};
  Node* head = nullptr; Node* tail = nullptr;
  a = b = c = 5;
  p->a = p->b = 0;
  arr[i++] = 7;
  x += y++;
  head = tail = new Node{1, nullptr};
  return a + b + c + p->a + arr[0] + x + head->val;
}
`;
  const r = await trace(code);
  const steps = r.trace.steps.filter((s) => s.file === "main" && s.fn === "main");
  /** The distinct states (by `view`) from the line's first stop up to the first stop after it. */
  const states = (text: string, view: (s: Step) => string) => {
    const ln = code.split("\n").findIndex((t) => t.includes(text)) + 1;
    const first = steps.findIndex((s) => s.line === ln);
    let last = first; while (steps[last + 1]?.line === ln) last++;
    const seq = steps.slice(first, last + 2).map(view);
    const dump = steps.slice(first, last + 2).map((s) => `line ${s.line} sub=${s.sub ?? "-"}: ${view(s)}`).join("\n");
    return { seq: seq.filter((v, k) => k === 0 || v !== seq[k - 1]), dump };
  };
  const h = new History(r.trace);
  const heap = (s: Step, ptr: string, f: string) => {
    const v = loc(s, ptr) as { obj?: string } | undefined;
    const o = v?.obj ? h.stateAt(r.trace.steps.indexOf(s)).objects[v.obj] : undefined;
    return o ? String(o.fields?.[f]) : "?";
  };
  let t = states("a = b = c = 5;", (s) => `${loc(s, "a")},${loc(s, "b")},${loc(s, "c")}`);
  assert.deepEqual(t.seq, ["0,0,0", "0,0,5", "0,5,5", "5,5,5"], t.dump);
  t = states("arr[i++] = 7;", (s) => `${loc(s, "i")},${JSON.stringify((loc(s, "arr") as { elems: Value[] }).elems)}`);
  assert.deepEqual(t.seq, ["0,[0,0]", "1,[0,0]", "1,[7,0]"], t.dump);
  t = states("x += y++;", (s) => `${loc(s, "x")},${loc(s, "y")}`);
  assert.deepEqual(t.seq, ["1,2", "1,3", "3,3"], t.dump);
  const ptr = (s: Step, n: string) => ((loc(s, n) as { ptr: string }).ptr === "0x0" ? "null" : "set");
  t = states("head = tail = new Node", (s) => `${ptr(s, "head")},${ptr(s, "tail")}`);
  assert.deepEqual(t.seq, ["null,null", "null,set", "set,set"], t.dump);
  t = states("p->a = p->b = 0;", (s) => `${heap(s, "p", "a")},${heap(s, "p", "b")}`);
  assert.deepEqual(t.seq, ["1,2", "1,0", "0,0"], t.dump);
  assert.equal(r.trace.end?.subStep?.armedAtEnd, 0);
});
