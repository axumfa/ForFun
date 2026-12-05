import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { interpret } from "../core/adapters/index.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-vb-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("std::vector<bool> is drawn as its booleans (it packs bits into words: the words must not appear as an array of numbers)", async () => {
  const f = path.join(tmp, "seen.cpp");
  const code = `#include <cstdio>
#include <vector>
int main() {
  std::vector<bool> seen(70, false);
  seen[0] = true; seen[2] = true; seen[69] = true;
  std::vector<bool> empty;
  int n = (int)seen.size();
  std::printf("%d %d\\n", n, (int)empty.size());
  return 0;
}
`;
  fs.writeFileSync(f, code);
  const r = await runTrace(f, cfg), h = new History(r.trace), lines = code.split("\n");
  const i = h.steps.findIndex((s) => /^\s*return/.test(lines[s.line - 1] ?? ""));
  const st = h.stateAt(i), scenes = interpret(st).scenes;
  assert.ok(!scenes.some((s) => /_M_p|_Bit_type/.test(s.title)), scenes.map((s) => s.title).join(" | "));
  const v = scenes.find((s) => s.title === "Vector seen")!;
  assert.ok(v, scenes.map((s) => s.title).join(" | "));
  const labels = v.nodes.map((n) => n.label);
  assert.equal(labels.length, 70, "all 70 bits, across two 64-bit words");
  assert.deepEqual([labels[0], labels[1], labels[2], labels[63], labels[64], labels[69]], ["true", "false", "true", "false", "false", "true"]);
  const e = st.frames[0]!.locals.empty as { kind?: string; elems?: unknown[] };
  assert.equal(e.kind, "vector"); assert.deepEqual(e.elems, []);
});
