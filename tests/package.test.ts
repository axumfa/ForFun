import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { EXAMPLES } from "../extension/src/examples.ts";

const ext = path.resolve(import.meta.dirname, "..", "extension");
const pkg = JSON.parse(fs.readFileSync(path.join(ext, "package.json"), "utf8"));

test("package.json: a workspace extension (runs inside the WSL remote, where g++/gdb live), main points at the bundle", () => {
  assert.deepEqual(pkg.extensionKind, ["workspace"]);
  assert.equal(pkg.main, "./dist/extension.js");
});

test("the .vsix file list has the bundle and engine but no Python bytecode from the build machine", { skip: !["dist/extension.js", "README.md"].every((f) => fs.existsSync(path.join(ext, f))) && "run `npm run build` first (dist/ and README.md are build outputs)" }, () => {
  const r = spawnSync("npx", ["--no-install", "vsce", "ls", "--no-dependencies"], { cwd: ext, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const files = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const must of ["dist/extension.js", "dist/webview.js", "engine/debugger/gdb_tracer.py", "engine/runtime/shim.cpp", "README.md",
    ...EXAMPLES.map((e) => `examples/${e.file}`), ...pkg.contributes.walkthroughs.flatMap((w: any) => w.steps.map((st: any) => st.media.markdown))]) assert.ok(files.includes(must), `${must} is packaged`);
  assert.deepEqual(files.filter((f) => /__pycache__|\.pyc$/.test(f)), [], "no bytecode in the package");
});

test("package.json: onboarding commands are declared; the walkthrough's pages exist and its command links point at declared commands", () => {
  const cmds = new Set(pkg.contributes.commands.map((c: { command: string }) => c.command));
  for (const c of ["dsv.visualize", "dsv.openExample", "dsv.checkSetup"]) assert.ok(cmds.has(c), c);
  const steps = pkg.contributes.walkthroughs.flatMap((w: any) => w.steps);
  assert.ok(steps.length >= 4);
  for (const st of steps) {
    assert.ok(fs.existsSync(path.join(ext, st.media.markdown)), st.media.markdown);
    for (const m of String(st.description).matchAll(/\(command:([\w.]+)\)/g)) assert.ok(cmds.has(m[1]), `${st.id} links to ${m[1]}`);
  }
  for (const e of EXAMPLES) assert.ok(fs.existsSync(path.join(ext, "..", "examples", e.file)), e.file);
});
