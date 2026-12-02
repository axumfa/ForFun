import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runTrace, type RunnerConfig } from "../extension/src/execution/runner.ts";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const cfg: RunnerConfig = { engineDir: path.join(root, "engine"), compiler: "g++", gdb: "gdb", std: "c++17", extraFlags: [],
  compileTimeoutMs: 30000, runTimeoutMs: 30000, maxSteps: 20000, maxOutputBytes: 1 << 20, maxMemoryMB: 0, isolateNetwork: false };

async function loadViewer() {
  const out = path.join(root, "tests", ".tmp-viewer.mjs");
  await build({ entryPoints: [path.join(root, "webview/src/components/Viewer.tsx")], bundle: true, platform: "node", format: "esm",
    outfile: out, jsx: "automatic", external: ["react", "react/jsx-runtime"], absWorkingDir: root });
  return (await import(out)).Viewer;
}

test("viewer renders a real trace through the adapters: stack, scene, freed pointer", async () => {
  const Viewer = await loadViewer();
  const file = path.join(root, "examples/linked-lists/singly.cpp");
  const r = await runTrace(file, cfg);
  const render = (idx: number) =>
    renderToStaticMarkup(createElement(Viewer, { fileName: "singly.cpp", sources: r.sources, trace: r.trace, programOutput: r.programOutput, initialStep: idx }));
  const first = render(0);
  assert.match(first, /line current/);
  assert.match(first, /step 1\/\d+/);
  assert.match(render(5), /step 6\//);
  const afterPush = r.trace.steps.findIndex((s) => s.events.some((e) => e.type === "object_created"));
  const html = render(afterPush);
  assert.match(html, /aria-label="Next heap change"/); assert.match(html, /aria-label="Previous heap change"/);
  assert.match(render(r.trace.steps.length - 1), /<button disabled=""[^>]*aria-label="Next heap change"/, "no next change after the last step");
  assert.match(html, /class="node box created/);                       // newly allocated node is highlighted as created
  assert.match(html, /Singly linked list of Node/);
});

test("viewer: Logical | Internal switch renders, reflects the chosen view, and the internal view draws coloured tree nodes", async () => {
  const Viewer = await loadViewer();
  const r = await runTrace(path.join(root, "examples/stl/map.cpp"), cfg);
  const idx = r.trace.steps.length - 2;
  const render = (stlView?: Record<string, "logical" | "internal">) =>
    renderToStaticMarkup(createElement(Viewer, { fileName: "map.cpp", sources: r.sources, trace: r.trace, programOutput: r.programOutput, initialStep: idx, stlView }));
  const logical = render();
  assert.match(logical, /<button class="on" aria-pressed="true"[^>]*>Logical<\/button>/);
  assert.match(logical, /<button[^>]*aria-pressed="false"[^>]*>Internal<\/button>/);
  assert.doesNotMatch(logical, /disabled=""/);
  const internal = render({ m: "internal" });
  assert.match(internal, /<button class="on" aria-pressed="true"[^>]*>Internal<\/button>/);
  assert.match(internal, /class="node circle live black/);
  assert.match(internal, /red-black tree/);
});

test("viewer: a multi-file trace has one tab per file (the visualized file under its own name, then the others), and the current line is marked in the file being run", async () => {
  const Viewer = await loadViewer();
  const dir = fs.mkdtempSync(path.join(root, "tests", ".tmp-mf-"));
  try {
    fs.writeFileSync(path.join(dir, "list.h"), "typedef struct Node { int val; struct Node *next; } Node;\nNode *push(Node *h, int v);\n");
    fs.writeFileSync(path.join(dir, "list.c"), "#include <stdlib.h>\n#include \"list.h\"\nNode *push(Node *h, int v) {\n  Node *n = malloc(sizeof *n);\n  n->val = v;\n  n->next = h;\n  return n;\n}\n");
    fs.writeFileSync(path.join(dir, "main.c"), "#include \"list.h\"\nint main(void) {\n  Node *h = 0;\n  h = push(h, 1);\n  return 0;\n}\n");
    const r = await runTrace(path.join(dir, "main.c"), { ...cfg, cCompiler: "gcc" });
    const i = r.trace.steps.findIndex((s) => s.file === "list.c" && s.line === 5);
    assert.ok(i > 0, "the trace steps into list.c");
    const html = renderToStaticMarkup(createElement(Viewer, { fileName: "main.c", sources: r.sources, trace: r.trace, programOutput: r.programOutput, initialStep: i }));
    const tabs = [...html.matchAll(/<div class="tabs">(.*?)<\/div>/g)][0]?.[1] ?? "";
    assert.deepEqual([...tabs.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]), ["main.c", "list.c"]);
    assert.match(tabs, /<button class="on">list\.c<\/button>/, "the file being run is the shown tab");
    assert.match(html, /class="line current"><span class="ln">5<\/span><span class="src">[^<]*(<[^>]+>[^<]*)*n-&gt;val = v;/, "line 5 of list.c is the current line");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("viewer: an uncaught exception is named in the status bar, and the program's stderr is shown (open, since it crashed)", async () => {
  const Viewer = await loadViewer();
  const dir = fs.mkdtempSync(path.join(root, "tests", ".tmp-exc-"));
  try {
    fs.writeFileSync(path.join(dir, "t.cpp"), "#include <stdexcept>\nint main() {\n  int x = 1;\n  if (x) throw std::logic_error(\"bad\");\n  return 0;\n}\n");
    const r = await runTrace(path.join(dir, "t.cpp"), cfg);
    const html = renderToStaticMarkup(createElement(Viewer, { fileName: "t.cpp", sources: r.sources, trace: r.trace, programOutput: r.programOutput, programStderr: r.programStderr, initialStep: r.trace.steps.length - 1 }));
    assert.match(html, /uncaught exception std::logic_error/);
    assert.match(html, /<details open=""><summary>Program errors \(stderr\)<\/summary><pre class="stderr">terminate called after throwing an instance of &#x27;std::logic_error&#x27;/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("viewer: a 60-node list is drawn folded (ends + where `head` points), with 'Show all' and zoom controls; the fold box is dashed and not a pointer", async () => {
  const Viewer = await loadViewer();
  const dir = fs.mkdtempSync(path.join(root, "tests", ".tmp-big-"));
  try {
    fs.writeFileSync(path.join(dir, "big.cpp"), "struct Node { int val; Node* next; };\nint main() {\n  Node* head = nullptr;\n  for (int i = 0; i < 60; i++) head = new Node{i, head};\n  return 0;\n}\n");
    const r = await runTrace(path.join(dir, "big.cpp"), cfg);
    const html = renderToStaticMarkup(createElement(Viewer, { fileName: "big.cpp", sources: r.sources, trace: r.trace, programOutput: r.programOutput, initialStep: r.trace.steps.length - 1 }));
    assert.match(html, /<span class="fold">\d+ of 60 nodes folded <button[^>]*>Show all<\/button><\/span>/);
    assert.match(html, /class="val">… \d+<\/text>/, "a placeholder box");
    assert.match(html, /class="edge fold/, "joined by fold edges");
    const drawn = (html.match(/class="node box/g) ?? []).length;
    assert.ok(drawn < 20, `${drawn} boxes drawn`);
    assert.match(html, /<span class="zoom" role="group" aria-label="Zoom">.*100%.*Fit<\/button><\/span>/);
    assert.match(html, /<text x="\d+" y="0" class="ptr ">head<\/text>/, "the node head points at stays");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
