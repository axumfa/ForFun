import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace, RunnerError, parseCompilerDiagnostics } from "../extension/src/execution/runner.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-diag-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("parseCompilerDiagnostics: gcc errors/warnings/notes with line and column, linker 'undefined reference' with a line, fatal errors", () => {
  const out = parseCompilerDiagnostics(`/w/p/main.cpp: In function 'int main()':
/w/p/main.cpp:2:22: error: invalid conversion from 'const char*' to 'int' [-fpermissive]
    2 | int main() { int x = "hello"; return x; }
      |                      ^~~~~~~
/w/p/main.cpp:3:5: warning: unused variable 'y' [-Wunused-variable]
/w/p/list.h:4:6: note: declared here
/w/p/other.c:1:10: fatal error: missing.h: No such file or directory
/usr/bin/ld: /tmp/ccX.o: in function \`main':
/w/p/main.c:5:(.text+0x26): undefined reference to \`push'
collect2: error: ld returned 1 exit status
`);
  assert.deepEqual(out, [
    { file: "/w/p/main.cpp", line: 2, col: 22, severity: "error", message: "invalid conversion from 'const char*' to 'int' [-fpermissive]" },
    { file: "/w/p/main.cpp", line: 3, col: 5, severity: "warning", message: "unused variable 'y' [-Wunused-variable]" },
    { file: "/w/p/list.h", line: 4, col: 6, severity: "note", message: "declared here" },
    { file: "/w/p/other.c", line: 1, col: 10, severity: "error", message: "missing.h: No such file or directory" },
    { file: "/w/p/main.c", line: 5, col: 0, severity: "error", message: "undefined reference to `push'" },
  ]);
  assert.deepEqual(parseCompilerDiagnostics(""), []);
});

test("a compile error carries the parsed diagnostics, located in the user's file", async () => {
  const f = path.join(tmp, "bad.cpp"); fs.writeFileSync(f, "int main() {\n  int x = \"hello\";\n  return x\n}\n");
  try { await runTrace(f, cfg); assert.fail("compiled"); }
  catch (e) {
    assert.ok(e instanceof RunnerError); assert.match(e.message, /compilation failed/);
    const errs = (e.diagnostics ?? []).filter((d) => d.severity === "error");
    assert.ok(errs.length >= 2, JSON.stringify(e.diagnostics));
    for (const d of errs) assert.equal(d.file, f);
    assert.deepEqual(errs.map((d) => d.line).slice(0, 2), [2, 3]);
  }
});
