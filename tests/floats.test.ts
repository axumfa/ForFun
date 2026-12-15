import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-float-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// NaN and ±Inf are valid float values (and the usual bit pattern of uninitialised float memory is often one of them).
// JSON has no literal for them: the trace must still be valid JSON (CI run 49366628864 failed with "trace line 1: invalid JSON"
// because an uninitialised float in an anonymous union read as NaN).
const CODE = `#include <cmath>
#include <cstdio>
struct P { float x; double y; };
int main() {
  float n = NAN;
  double inf = INFINITY, minf = -INFINITY, ok = 1.5;
  P* p = new P{NAN, -INFINITY};
  float arr[3] = {1.0f, NAN, INFINITY};
  std::printf("%d %d %g %g\\n", std::isnan(n), std::isinf(inf), minf, ok + arr[0] + p->x * 0);
  delete p;
  return 0;
}
`;

test("NaN and ±Inf floats keep the trace valid JSON and are shown as nan / inf / -inf", async () => {
  const file = path.join(tmp, "nonfinite.cpp"); fs.writeFileSync(file, CODE);
  const r = await runTrace(file, cfg);
  assert.equal(r.trace.end?.reason, "exited");
  assert.equal(r.programOutput.trim(), "1 1 -inf nan");
  const h = new History(r.trace);
  const line = CODE.split("\n").findIndex((t) => t.includes("std::printf")) + 1;
  const st = h.stateAt(h.steps.findIndex((s) => s.line === line));
  const loc = st.frames.at(-1)!.locals;
  assert.equal(loc.n, "nan");
  assert.equal(loc.inf, "inf");
  assert.equal(loc.minf, "-inf");
  assert.equal(loc.ok, 1.5, "finite floats stay numbers");
  assert.deepEqual((loc.arr as any).elems, [1, "nan", "inf"]);
  const obj = Object.values(st.objects).find((o) => o.type === "P")!;
  assert.deepEqual([obj.fields.x, obj.fields.y], ["nan", "-inf"]);
});
