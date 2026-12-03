import test from "node:test";
import assert from "node:assert/strict";
import { checkSetup } from "../extension/src/execution/runner.ts";
import { cfg } from "./helpers.ts";

test("checkSetup: on a working Linux machine every required tool is found, with its version; gdb's Python is reported", () => {
  const r = checkSetup({ ...cfg, cCompiler: "gcc" });
  const by = Object.fromEntries(r.map((i) => [i.name, i]));
  for (const k of ["Platform", "C++ compiler", "C compiler", "GDB", "GDB Python"]) assert.ok(by[k], `${k} reported`);
  for (const k of ["Platform", "C++ compiler", "C compiler", "GDB"]) assert.equal(by[k]!.ok, true, `${k}: ${by[k]!.detail}`);
  assert.match(by["C++ compiler"]!.detail, /\d+\.\d+/); assert.match(by["GDB"]!.detail, /\d+\.\d+/);
  assert.match(by["GDB Python"]!.detail, /^3\.\d+/);
  assert.ok(r.every((i) => typeof i.detail === "string" && i.detail.length > 0));
});

test("checkSetup: a missing tool is a problem with an install hint", () => {
  const r = checkSetup({ ...cfg, gdb: "dsv-no-such-gdb", compiler: "dsv-no-such-g++" });
  const gdb = r.find((i) => i.name === "GDB")!, cxx = r.find((i) => i.name === "C++ compiler")!;
  assert.equal(gdb.ok, false); assert.match(gdb.fix ?? "", /apt install gdb/);
  assert.equal(cxx.ok, false); assert.match(cxx.fix ?? "", /apt install g\+\+/);
  assert.equal(r.find((i) => i.name === "GDB Python")!.ok, false, "cannot be checked without gdb");
});
