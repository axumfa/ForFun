import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { runTrace } from "../extension/src/execution/runner.ts";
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
