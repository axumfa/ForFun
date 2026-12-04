import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { runTrace, uncaughtException } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { findings } from "../core/analysis/findings.ts";
import { cfg } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsvcrash-"));
const src = (name: string, code: string) => { const p = path.join(tmp, name); fs.writeFileSync(p, code); return p; };
const trace = async (name: string, code: string) => { const file = src(name, code), r = await runTrace(file, cfg); return { r, h: new History(r.trace), lines: code.split("\n") }; };

// One line, several statements: the tracer splits it for sub-stepping. gdb's own table has only two rows for it.
const ONE_LINE = `struct N { int v; N* next; };
int main() { N* a = new N{1, nullptr}; N* b = nullptr; a->next = b; int x = a->next->v; return x; }
`;

test("a crash on a split line reports the program as it was: the block it allocated is live, not freed (no spurious dangling/double-free finding)", async () => {
  const { r, h, lines } = await trace("one_line.cpp", ONE_LINE);
  assert.equal(r.trace.end?.reason, "crashed"); assert.equal(r.trace.end?.signal, "SIGSEGV");
  const st = h.stateAt(h.length - 1), a = (st.frames[0]!.locals as Record<string, { kind?: string }>).a;
  assert.equal(a?.kind, "object", `pointer a was reported as '${a?.kind}'; the program never freed it`);
  assert.deepEqual(findings(h, lines).filter((f) => f.code === "dangling" || f.code === "double-free"), []);
  assert.equal(r.trace.end?.doubleFrees, undefined);
});

test("find_bias: a binary whose gdb line table has only two rows for the line is not given a spurious bias (a wrong bias puts int3 inside instructions and corrupts the program)", () => {
  // The rows of the one-line program above (addr, file, line, is_stmt, column, discriminator): gdb knows (2, 0x401146) and (2, 0x40114e); 0x401180 / 0x401188 are 8 apart too.
  const py = `
import sys, json
sys.path.insert(0, ${JSON.stringify(path.join(root, "engine/debugger"))})
import linetable
rows = [(0x401146, "segv.cpp", 2, True, 12, 0), (0x40114e, "segv.cpp", 2, True, 37, 0), (0x401158, "segv.cpp", 2, False, 37, 1), (0x401173, "segv.cpp", 2, False, 37, 4),
        (0x401180, "segv.cpp", 2, True, 43, 6), (0x401188, "segv.cpp", 2, True, 64, 6), (0x401194, "segv.cpp", 2, True, 80, 6), (0x40119c, "segv.cpp", 2, True, 73, 6),
        (0x4011a1, "segv.cpp", 2, True, 96, 6), (0x4011a4, "segv.cpp", 2, True, 99, 0), (0x4011a6, "segv.cpp", None, True, 99, 0)]
print(json.dumps(linetable.find_bias([(2, 0x401146), (2, 0x40114e)], linetable.Table(rows), "segv.cpp")))`;
  const bias = JSON.parse(execFileSync("python3", ["-I", "-c", py], { encoding: "utf8" }));
  assert.ok(bias === 0 || bias === null, `bias ${bias}: a non-PIE binary has bias 0 (a load bias is a multiple of the page size)`);
});

test("invariant: once SIGSEGV has stopped the program, no inferior code runs again (a SIGSEGV handler never gets to run)", async () => {
  const { r } = await trace("handler.cpp", `#include <csignal>
#include <unistd.h>
static void on_segv(int) { const char m[] = "HANDLER RAN\\n"; ssize_t w = write(1, m, sizeof m - 1); (void)w; _exit(0); }
int main() {
  std::signal(SIGSEGV, on_segv);
  int* p = nullptr;
  *p = 1;
  return 0;
}
`);
  assert.equal(r.trace.end?.reason, "crashed");
  assert.doesNotMatch(r.programOutput, /HANDLER/, "the tracer resumed the program after the fatal signal");
});

test("defence in depth: even if the armed addresses come out wrong, no breakpoint is armed inside an instruction (the line is read whole, the program runs unmodified)", async () => {
  // A line with three statements is armed on every toolchain (tests/substep.test.ts relies on it); the exit code a + b + tmp = 4 shows the program ran unmodified.
  const SWAP = "int main() {\n  int a = 1, b = 2, tmp = 0;\n  tmp = a; a = b; b = tmp;\n  return a + b + tmp;\n}\n";
  const sub = (r: { trace: { end?: { subStep?: unknown } } }) => r.trace.end?.subStep as { subSteps: number; note?: string };
  const normal = await trace("swap_normal.cpp", SWAP);
  assert.ok(sub(normal.r).subSteps > 0, "premise: the swap line is split into sub-steps when the bias is right");
  process.env.DSV_TEST_ARM_SHIFT = "1";   // every address shifted by one byte: not instruction starts
  try {
    const { r } = await trace("swap_forced.cpp", SWAP);
    assert.match(sub(r).note ?? "", /instruction boundaries/, `subStep note: ${sub(r).note}`);
    assert.equal(sub(r).subSteps, 0, "the line was read whole");
    assert.equal(r.trace.end?.reason, "exited"); assert.equal(r.trace.end?.exitCode, 4, "the program ran unmodified");
  } finally { delete process.env.DSV_TEST_ARM_SHIFT; }
});

// --- crash reporting: uncaught exceptions, stdout/stderr around a crash ---
test("an uncaught C++ exception is a crash at the throw line, with the exception's type and what(); the program is not resumed after its SIGABRT", async () => {
  const { r, h, lines } = await trace("uncaught.cpp", `#include <stdexcept>
int f(int x) {
  if (x > 2) throw std::runtime_error("too big");
  return x;
}
int main() {
  int s = 0;
  for (int i = 0; i < 5; i++) s += f(i);
  return s;
}
`);
  const end = r.trace.end!;
  assert.equal(end.reason, "crashed", JSON.stringify(end)); assert.equal(end.signal, "SIGABRT"); assert.equal(end.line, 3);
  assert.deepEqual(end.exception, { type: "std::runtime_error", what: "too big" });
  assert.match(r.programStderr, /terminate called after throwing an instance of 'std::runtime_error'/);
  const crash = findings(h, lines).find((f) => f.code === "crash");
  assert.match(crash?.message ?? "", /uncaught exception std::runtime_error \("too big"\)/, crash?.message);
});

test("output printed before a crash is not lost (stdout is unbuffered), with or without a newline", async () => {
  const { r } = await trace("abort_out.c", `#include <stdio.h>
#include <stdlib.h>
int main(void) {
  printf("before\\n");
  printf("no newline");
  abort();
}
`);
  assert.equal(r.trace.end?.reason, "crashed"); assert.equal(r.programOutput, "before\nno newline");
});

test("the program's stderr is captured on its own, apart from stdout", async () => {
  const { r } = await trace("stderr.cpp", `#include <cstdio>
#include <iostream>
int main() {
  std::printf("out\\n");
  std::fprintf(stderr, "warn %d\\n", 1);
  std::cerr << "cerr line" << std::endl;
  return 0;
}
`);
  assert.equal(r.programOutput, "out\n"); assert.equal(r.programStderr, "warn 1\ncerr line\n");
});

test("uncaughtException: parses libstdc++'s terminate message (with or without what())", () => {
  assert.deepEqual(uncaughtException("terminate called after throwing an instance of 'std::out_of_range'\n  what():  vector::_M_range_check: __n (which is 5) >= this->size() (which is 3)\n"),
    { type: "std::out_of_range", what: "vector::_M_range_check: __n (which is 5) >= this->size() (which is 3)" });
  assert.deepEqual(uncaughtException("terminate called after throwing an instance of 'int'\n"), { type: "int" });
  assert.equal(uncaughtException("terminate called without an active exception\n"), undefined);
  assert.equal(uncaughtException(""), undefined);
});

test("a crash inside another user file names that file and line", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "mf-"));
  fs.writeFileSync(path.join(dir, "list.h"), "typedef struct Node { int val; struct Node *next; } Node;\nint second(Node *h);\n");
  fs.writeFileSync(path.join(dir, "list.c"), "#include \"list.h\"\nint second(Node *h) {\n  return h->next->val;\n}\n");
  fs.writeFileSync(path.join(dir, "main.c"), "#include \"list.h\"\nint main(void) {\n  Node a = {1, 0};\n  return second(&a);\n}\n");
  const r = await runTrace(path.join(dir, "main.c"), cfg), h = new History(r.trace);
  assert.equal(r.trace.end?.reason, "crashed"); assert.equal(r.trace.end?.file, "list.c"); assert.equal(r.trace.end?.line, 3);
  const crash = findings(h, fs.readFileSync(path.join(dir, "main.c"), "utf8").split("\n")).find((f) => f.code === "crash");
  assert.match(crash?.message ?? "", /received SIGSEGV at list\.c:3/, crash?.message);
});

// --- runaway recursion and compile errors ---
test("runaway recursion stops at the depth limit (dsv.maxDepth) with the function and line, instead of running into the time limit", async () => {
  const code = `int f(int n) {
  int x = n + 1;
  return f(x) + 1;
}
int main() {
  return f(0);
}
`;
  const t0 = Date.now(), r = await runTrace(src("runaway.cpp", code), { ...cfg, maxDepth: 40 }), h = new History(r.trace);
  const end = r.trace.end!;
  assert.equal(end.reason, "depth_limit", JSON.stringify(end)); assert.equal(end.file, "main"); assert.ok(end.line === 2 || end.line === 3, String(end.line));
  assert.match(end.message ?? "", /deeper than 40 calls in f/);
  assert.ok(Date.now() - t0 < 30000, "well before the time limit");
  const w = findings(h, code.split("\n")).find((f) => f.code === "depth");
  assert.match(w?.message ?? "", /f calls itself more than 40 levels deep/, w?.message);
});

test("recursion below the depth limit runs to the end", async () => {
  const r = await runTrace(src("depth_ok.cpp", "int sum(int n) {\n  return n == 0 ? 0 : n + sum(n - 1);\n}\nint main() {\n  return sum(30) - 465;\n}\n"), { ...cfg, maxDepth: 40 });
  assert.equal(r.trace.end?.reason, "exited"); assert.equal(r.trace.end?.exitCode, 0);
});

// --- compiler-made locals (`__for_range`, `__for_begin`, ...) read before their initialisation ---
test("a hidden __ local that refers into a shared library's memory is stale stack data and is not shown; hidden locals into the heap, and ordinary names, are", async () => {
  // The names start with __ like the compiler's own range-for variables; `stdout` points into libc's data, as a stale __for_range did on ubuntu-latest.
  const { r, h } = await trace("hidden.cpp", `#include <cstdio>
int main() {
  FILE* __stale_ptr = stdout;
  FILE& __stale_ref = *stdout;
  int* __heap_ptr = new int(5);
  FILE* visible = stdout;
  int done = 1;
  return done - 1 + (__stale_ptr == &__stale_ref ? 0 : 1) + (*__heap_ptr - 5) + (visible ? 0 : 1);
}
`);
  assert.equal(r.trace.end?.reason, "exited"); assert.equal(r.trace.end?.exitCode, 0);
  const st = h.stateAt(h.steps.findIndex((s) => s.line === 8)), locals = Object.keys(st.frames[0]!.locals);
  assert.ok(!locals.includes("__stale_ptr") && !locals.includes("__stale_ref"), locals.join(","));
  assert.ok(locals.includes("__heap_ptr") && locals.includes("visible") && locals.includes("done"), locals.join(","));
});
