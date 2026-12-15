import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace, startupReport } from "../extension/src/execution/runner.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-start-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const file = path.join(tmp, "p.cpp");
fs.writeFileSync(file, "int main() {\n  int a = 1;\n  return a;\n}\n");

// A run that times out before its first step used to say only that (tests/c.test.ts on 2026-12-11, tests/substep.test.ts on CI
// run 49573460516): the error now names the tracer's last startup phase, so the next occurrence shows where it hung.
for (const phase of ["run", "stopped at main", "arm"]) {
  test(`a hang before the first step (at '${phase}') is reported with the phase it hung in`, async () => {
    process.env.DSV_TEST_HANG_AT = phase;
    try {
      await assert.rejects(runTrace(file, { ...cfg, runTimeoutMs: 4000 }), (e: Error) => {
        assert.match(e.message, /timed out after 4000 ms before the first step/);
        assert.match(e.message, new RegExp(`last tracer phase: ${phase}\\b`));
        assert.doesNotMatch(e.message, /dsv-phase:/, "phase lines are summarised, not dumped");
        return true;
      });
    } finally { delete process.env.DSV_TEST_HANG_AT; }
  });
}

test("startupReport: no phase line means gdb never ran the tracer; other gdb output is kept", () => {
  assert.equal(startupReport(""), " (the tracer never started)");
  assert.equal(startupReport("dsv-phase: setup\ndsv-phase: run\nwarning: x\n"), " (last tracer phase: run); debugger output:\nwarning: x");
});

test("a normal run still succeeds (phase lines do not disturb the trace)", async () => {
  const r = await runTrace(file, cfg);
  assert.equal(r.trace.end?.reason, "exited");
  assert.ok(r.trace.steps.length >= 2);
});

// Root cause of those hangs (reproduced 1 in 2000 runs under load, then caught by a watcher): the program had stopped (ptrace
// "tracing stop") but gdb's main thread waited in sigsuspend for the SIGCHLD forever. The tracer's watchdog thread (Python) was
// started with no signals blocked, so the kernel could deliver the process-directed SIGCHLD to it instead of to gdb's main thread.
// INVARIANT: every thread of the gdb process except its main thread blocks SIGCHLD (gdb's own worker threads already do).
test("INVARIANT: the tracer's own threads block SIGCHLD (else gdb can miss the program's stop and wait forever)", async () => {
  process.env.DSV_TEST_REPORT_MASKS = "1";
  let log: string;
  try { log = (await runTrace(file, cfg)).log; } finally { delete process.env.DSV_TEST_REPORT_MASKS; }
  const threads = [...log.matchAll(/^dsv-mask: (\d+) (\d+) ([0-9a-f]+) (.*)$/gm)].map((m) => ({ tid: m[1], pid: m[2], blk: BigInt("0x" + m[3]), name: m[4] }));
  const others = threads.filter((t) => t.tid !== t.pid);
  assert.ok(others.some((t) => t.name === "dsv-watchdog"), `the watchdog thread is listed: ${JSON.stringify(threads.map((t) => t.name))}`);
  const SIGCHLD = 1n << 16n;
  for (const t of others) assert.ok(t.blk & SIGCHLD, `thread ${t.name} (${t.tid}) does not block SIGCHLD: SigBlk=${t.blk.toString(16)}`);
});
