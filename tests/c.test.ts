import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { load, stepAt, scenesAt, chain, ptrTarget, outEdges, cfg } from "./helpers.ts";
import { runTrace, RunnerError, languageOf, makeDriver } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { setupTemplate } from "../extension/src/commands/templates.ts";

const printed = (o: string) => o.trim().split(/\s+/);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-ctest-"));
const src = (name: string, code: string) => { const p = path.join(tmp, name); fs.writeFileSync(p, code); return p; };
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("C BST: in-order of the drawn tree equals program output; BST property holds", async () => {
  const l = await load("c/bst.c");
  const { scenes } = scenesAt(l, stepAt(l, "inorder(root);"));
  const sc = scenes.find((s) => s.kind === "binary-tree")!;
  assert.ok(sc);
  const inorder = (id: string | null | undefined): number[] => {
    if (!id) return [];
    const L = outEdges(sc, id, "left")[0]?.to, R = outEdges(sc, id, "right")[0]?.to;
    return [...inorder(L), Number(sc.nodes.find((n) => n.id === id)!.label), ...inorder(R)];
  };
  const seq = inorder(ptrTarget(sc, "root"));
  assert.deepEqual(seq.map(String), printed(l.output));
  assert.deepEqual(seq, [...seq].sort((a, b) => a - b));
  assert.equal(sc.nodes.length, 5);
});

test("C singly list (malloc/free, typedef'd node): drawn order equals the output; free() leaves no live edge to the freed node", async () => {
  const l = await load("c/singly.c");
  const { scenes } = scenesAt(l, stepAt(l, "for (Node* c = head"));
  const sc = scenes.find((s) => s.kind === "singly-linked-list")!;
  assert.ok(sc);
  assert.deepEqual(chain(sc, ptrTarget(sc, "head")), printed(l.output));            // 1 2 4
  const i = l.history.steps.findIndex((s) => s.events.some((e) => e.type === "object_freed"));
  assert.ok(i >= 0);
  const freed = (l.history.steps[i]!.events.find((e) => e.type === "object_freed") as { addr: string }).addr;
  const sc2 = scenesAt(l, i).scenes.find((s) => s.kind === "singly-linked-list")!;
  assert.equal(sc2.edges.filter((e) => e.to === freed && !e.id.includes("freed")).length, 0);
});

test("C dynamic array grown with realloc: the drawn array holds the printed values; realloc(NULL, n) is the first allocation", async () => {
  const l = await load("c/dynarray.c");
  const { scenes, state } = scenesAt(l, stepAt(l, "for (int i = 0; i < v.len"));
  const arr = scenes.find((s) => s.kind === "array" && s.title.includes("int["))!;
  assert.ok(arr);
  assert.deepEqual(arr.nodes.map((n) => n.label).slice(0, 7), printed(l.output));     // 1 4 9 16 25 36 49 (capacity 8: one unused cell)
  assert.equal(Object.values(state.objects).filter((o) => o.state === "LIVE").length, 1, "only the current block is live; the moved-from blocks are not");
});

test("C hash table (anonymous typedef Table): drawn chains equal the printed chains", async () => {
  const l = await load("c/hash.c");
  const { scenes } = scenesAt(l, stepAt(l, "for (int b = 0"));
  const sc = scenes.find((s) => s.kind === "hash-table")!;
  assert.ok(sc);
  const bucket = (i: number) => { const e = sc.edges.find((x) => x.from === `${sc.id}[${i}]`); return e ? chain(sc, e.to) : []; };
  const lines = l.output.trim().split("\n").map((ln) => ln.split(":")[1]!.trim().split(/\s+/).filter(Boolean).map((kv) => kv.split("=")[0]!));
  for (let b = 0; b < 5; b++) assert.deepEqual(bucket(b), lines[b], `bucket ${b}`);
  assert.deepEqual(bucket(1), ["11", "6", "1"]);
  assert.match(sc.nodes.find((n) => n.label === "6")!.sub ?? "", /val=666/);
});

test("type names: anonymous typedef struct is named by the typedef; 'struct Node' and 'Node' are one type", async () => {
  const l = await load("c/dynarray.c");
  const v = l.history.stateAt(l.history.length - 2).frames[0]!.locals.v as { kind: string; type: string };
  assert.equal(v.type, "Vec");
  const s = await load("c/singly.c");
  const st = s.history.stateAt(stepAt(s, "for (Node* c = head"));
  const types = new Set(Object.values(st.objects).map((o) => o.type));
  assert.deepEqual([...types], ["Node"]);                                            // allocated as Node*, fields declared 'struct Node *'
  const first = Object.values(st.objects).find((o) => o.state === "LIVE")!;
  assert.equal((first.fields!.next as { to?: string }).to, "Node");
});

test("realloc keeps the learned type, whether the block grows in place or moves", async () => {
  // p teaches the tracer 'int'; after p = NULL only the untyped void* q refers to the block, so only the remembered type can keep it drawn.
  const p = src("realloc_types.c", `#include <stdlib.h>
int main(void) {
  int* p = malloc(4 * sizeof(int));
  p[0] = 1; p[1] = 2; p[2] = 3; p[3] = 4;
  void* q = p;
  p = NULL;
  q = realloc(q, 16 * sizeof(int));
  void* r = malloc(8);
  q = realloc(q, 1024);
  free(q);
  free(r);
  return 0;
}
`);
  const r = await runTrace(p, cfg);
  const h = new History(r.trace);
  const at = (line: number) => h.stateAt(h.steps.findIndex((s) => s.file === "main" && s.line === line));
  const live = (st: ReturnType<typeof at>) => Object.values(st.objects).filter((o) => o.state === "LIVE");
  const before = live(at(7))[0]!, inPlace = live(at(8))[0]!, moved = live(at(10))[0]!;     // state observed before each line runs
  assert.equal(before.type, "int[]"); assert.equal(before.elems!.length, 4);
  assert.equal(inPlace.addr, before.addr, "test premise: the block next to the top chunk grows in place");
  assert.equal(inPlace.type, "int[]"); assert.equal(inPlace.elems!.length, 16); assert.deepEqual(inPlace.elems!.slice(0, 4), [1, 2, 3, 4]);
  assert.notEqual(moved.addr, before.addr, "test premise: with a neighbour in the way the block must move");
  assert.equal(moved.type, "int[]"); assert.equal(moved.elems!.length, 256); assert.deepEqual(moved.elems!.slice(0, 4), [1, 2, 3, 4]);
  assert.equal(live(at(10)).length, 1, "only the new block is live");
  assert.equal(at(10).objects[before.addr]!.state, "FREED", "the moved-from block is reported freed, as free() would");
});

test("language is chosen by extension: .c is C, .cpp .cc .cxx .C are C++", () => {
  for (const f of ["a.c", "/x/y/b.c"]) assert.equal(languageOf(f), "c", f);
  for (const f of ["a.cpp", "a.cc", "a.cxx", "a.C", "a.hpp"]) assert.equal(languageOf(f), "c++", f);
});

test("C driver mode: generated main(void), the file's own main() is not run", async () => {
  assert.match(makeDriver("/f.c", "x();", "c"), /int main\(void\) \{/);
  assert.match(makeDriver("/f.cpp", "x();", "c++"), /int main\(\) \{/);
  const p = src("lib.c", `#include <stdlib.h>
typedef struct N { int v; struct N* next; } N;
N* push(N* h, int v) { N* n = malloc(sizeof(N)); n->v = v; n->next = h; return n; }
int main(void) { return 42; }
`);
  const r = await runTrace(p, { ...cfg, entry: { setup: "N* h = NULL;\nh = push(h, 1);\nh = push(h, 2);" } });
  assert.equal(r.trace.end?.exitCode, 0);                       // would be 42 if the file's main() had run
  assert.match(r.sources.driver!, /int main\(void\)/);
  assert.ok(r.trace.steps.some((s) => s.events.some((e) => e.type === "object_created")));
});

test("C is compiled with the C compiler (-std from cStd, -lm linked); a C++-only construct is a compile error", async () => {
  const ok = src("m.c", `#include <math.h>
#include <stdio.h>
int main(void) { volatile double x = 16.0; printf("%g\\n", sqrt(x)); return 0; }
`);
  const r = await runTrace(ok, cfg);
  assert.equal(r.programOutput.trim(), "4");
  const bad = src("bad.c", `int main(void) { int* p = new int(3); return 0; }\n`);
  await assert.rejects(runTrace(bad, cfg), (e: unknown) => e instanceof RunnerError && /compilation failed/.test(e.message));
  const c23 = src("std.c", `int main(void) { int x = 0b101; return x == 5 ? 0 : 1; }\n`);          // binary literals: GNU extension in c11, standard in c23
  assert.equal((await runTrace(c23, { ...cfg, cStd: "c2x" })).trace.end?.exitCode, 0);
  const flag = src("flag.c", `#ifndef DSV_TEST\n#error need the flag\n#endif\nint main(void) { return 0; }\n`);
  assert.equal((await runTrace(flag, { ...cfg, extraCFlags: ["-DDSV_TEST"] })).trace.end?.exitCode, 0);
});

test("setup template: C uses struct syntax (no 'Node obj;' for a plain struct), typedef names are used bare", () => {
  assert.equal(setupTemplate({ kind_: "class", name: "Node" }, "c"), "struct Node obj = {0}; /* use &obj */");
  assert.equal(setupTemplate({ kind_: "class", name: "Vec", typedef: true }, "c"), "Vec obj = {0}; /* use &obj */");
  assert.equal(setupTemplate({ kind_: "class", name: "Node" }, "c++"), "Node obj; /* obj.method(); */");
  assert.equal(setupTemplate({ kind_: "function", name: "push", params: "Node* h, int v" }, "c"), "push(/* Node* h, int v */);");
});

test("C strings: char* shows its text, char[] members are the node's label (not a separate numeric array), an int[N][N] 0/1 table named adj is a matrix", async () => {
  const l = await load("c/strings_matrix.c");
  const sc = scenesAt(l, stepAt(l, "printf(\"%d %d %s\\n\"")).scenes;
  const list = sc.find((s) => s.kind === "singly-linked-list")!;
  assert.deepEqual(chain(list, ptrTarget(list, "head")), ["\"bob\"", "\"ann\""], "newest first, labelled by the name text");
  assert.deepEqual(list.nodes.map((n) => n.sub).sort(), ["age=20", "age=21"]);
  const names = sc.find((s) => s.title === "Array names")!;
  assert.deepEqual(names.nodes.map((n) => n.label), ["\"ann\"", "\"bob\""]);
  assert.ok(!sc.some((s) => /\.name\b/.test(s.title)), "no numeric scene for the char[16] members: " + sc.map((s) => s.title).join(" | "));
  const g = sc.find((s) => s.kind === "graph")!;
  assert.match(g.title, /adjacency matrix/);
  assert.equal(g.edges.length, 3, "0-1, 1-2, 3-4 (symmetric, drawn undirected)");
  const ring = sc.find((s) => s.title === "Array r.buf")!;
  assert.deepEqual(ring.nodes.map((n) => n.label), ["6", "8", "9", "5"], "the 5th push wrapped around to slot 0");
  assert.deepEqual(ring.markers.map((m) => m.name).sort(), ["head", "tail"]);
});

test("char[] buffers are drawn as characters, and `const char*` values are decoded in the variables/explanations", async () => {
  const f = path.join(tmp, "chars.c");
  fs.writeFileSync(f, `#include <stdio.h>\n#include <string.h>\nint main(void) {\n  char buf[6];\n  strcpy(buf, "hey");\n  const char* p = buf;\n  printf("%s\\n", p);\n  return 0;\n}\n`);
  const r = await runTrace(f, cfg), h = new History(r.trace);
  const i = h.steps.findIndex((s) => s.line === 7);
  const sc = scenesAt({ history: h } as never, i).scenes.find((s) => s.title === "Array buf")!;
  assert.deepEqual(sc.nodes.slice(0, 4).map((n) => n.label), ["h", "e", "y", "\\0"], "'hey' and its terminator; the cells after it are uninitialised bytes");
  const frame = h.stateAt(i).frames[0]!.locals.p as { str?: string };
  assert.equal(frame.str, "hey");
});

test("C queue whose front/rear live in a heap struct: the list is a queue with pointers q->front / q->rear; no extra scene for the holder", async () => {
  const l = await load("c/queue_list.c");
  const { scenes } = scenesAt(l, stepAt(l, "printf(\"\\n\");"));
  const sc = scenes.find((s) => s.kind === "queue")!;
  assert.ok(sc, scenes.map((s) => `${s.kind}:${s.title}`).join(" | "));
  assert.deepEqual(chain(sc, ptrTarget(sc, "q->front")), printed(l.output));         // 20 30 40
  assert.equal(sc.nodes.find((n) => n.id === ptrTarget(sc, "q->rear"))?.label, "40");
  assert.deepEqual(scenes.filter((s) => s.kind === "generic").map((s) => s.title), []);
});

const graphEdges = (sc: { edges: { from: string; to: string; label?: string }[] }) =>
  sc.edges.map((e) => `${e.from.split(".v").pop()}>${e.to.split(".v").pop()}${e.label ? ":" + e.label : ""}`).sort();

test("C adjacency list (array of edge chains, Edge { to, next }): drawn as a directed graph whose edges equal the printed ones, not as a hash table", async () => {
  const l = await load("c/adjlist.c");
  const { scenes } = scenesAt(l, stepAt(l, "printf(\"\\n\");"));
  assert.equal(scenes.filter((s) => s.kind === "hash-table").length, 0, scenes.map((s) => `${s.kind}:${s.title}`).join(" | "));
  const g = scenes.find((s) => s.kind === "graph")!;
  assert.ok(g);
  assert.equal(g.nodes.length, 5);
  assert.deepEqual(graphEdges(g), printed(l.output).sort());                          // 0>1 0>2 1>3 2>4 3>4
  assert.ok(g.edges.every((e) => e.directed));
  assert.deepEqual(scenes.filter((s) => s.kind === "generic" || s.kind === "singly-linked-list").map((s) => s.title), []);
});

test("C weighted undirected adjacency list (struct with dest + weight): weights are edge labels; a real hash table with a 'v' field stays a hash table", async () => {
  const f = src("wgraph.c", `#include <stdlib.h>
typedef struct AdjNode { int dest, weight; struct AdjNode *next; } AdjNode;
AdjNode *adj[4];
void add1(int u, int v, int w) { AdjNode *a = malloc(sizeof *a); a->dest = v; a->weight = w; a->next = adj[u]; adj[u] = a; }
void add(int u, int v, int w) { add1(u, v, w); add1(v, u, w); }
typedef struct Slot { int k, v; struct Slot *next; } Slot;
Slot *buckets[3];
int main(void) {
  add(0, 1, 5); add(1, 2, 7); add(2, 3, 1);
  for (int i = 0; i < 6; i++) { Slot *s = malloc(sizeof *s); s->k = i * 10; s->v = i % 3; s->next = buckets[i % 3]; buckets[i % 3] = s; }
  return 0;
}
`);
  const r = await runTrace(f, { ...cfg, cCompiler: "gcc" });
  const h = new History(r.trace);
  const scenes = (await import("../core/adapters/index.ts")).interpret(h.stateAt(h.length - 2)).scenes;
  const g = scenes.find((s) => s.kind === "graph")!;
  assert.ok(g, scenes.map((s) => `${s.kind}:${s.title}`).join(" | "));
  assert.deepEqual(graphEdges(g), ["0>1:5", "1>2:7", "2>3:1"]);
  assert.ok(g.edges.every((e) => !e.directed));
  assert.ok(scenes.some((s) => s.kind === "hash-table" && s.title.includes("buckets")));
});

test("C array of records: each cell is labelled by its name field (text, not char codes), the other fields below", async () => {
  const l = await load("c/students.c");
  const { scenes } = scenesAt(l, stepAt(l, "printf(\"\\n\");"));
  const arr = scenes.find((s) => s.kind === "array" && s.title.endsWith(" s"))!;
  assert.ok(arr, scenes.map((s) => s.title).join(" | "));
  assert.deepEqual(arr.nodes.map((n) => n.label), printed(l.output).map((x) => JSON.stringify(x)));   // "Dee" "Cid" "Bob" "Ann"
  assert.match(arr.nodes[0]!.sub ?? "", /^103,3\.7/);
  assert.ok(!arr.nodes.some((n) => /\[\d+,/.test(`${n.label} ${n.sub} ${n.tip}`)), "no char codes");
});

const forestEdges = (sc: { edges: { from: string; to: string }[] }) => sc.edges.map((e) => `${e.from.split(".v").pop()}>${e.to.split(".v").pop()}`).sort();

test("C union-find: parent[] is also drawn as a forest whose edges are i -> parent[i]; the array scene stays; rank[] is not a forest", async () => {
  const l = await load("c/union_find.c");
  const { scenes } = scenesAt(l, stepAt(l, "printf(\"\\n\");"));
  const par = printed(l.output).map(Number);                                    // 0 0 0 2 4 5 5 7
  const f = scenes.find((s) => s.title.startsWith("Union-find forest"))!;
  assert.ok(f, scenes.map((s) => s.title).join(" | "));
  assert.equal(f.nodes.length, 8);
  assert.deepEqual(forestEdges(f), par.map((p, i) => `${i}>${p}`).filter((_, i) => par[i] !== i).sort());
  assert.ok(f.edges.every((e) => e.directed));
  const roots = par.filter((p, i) => p === i).length;                          // 0, 4, 5, 7
  assert.match(f.title, new RegExp(`${roots} sets`));
  assert.ok(scenes.some((s) => s.kind === "array" && s.title.endsWith(" parent")));
  assert.equal(scenes.filter((s) => s.title.startsWith("Union-find forest")).length, 1);
  // before initialisation (all zero: 0 is its own root, everyone else points at 0) it is still a valid forest; garbage that is not a forest is never drawn
  const first = scenesAt(l, stepAt(l, "unite(0, 1);")).scenes.find((s) => s.title.startsWith("Union-find forest"))!;
  assert.equal(first.edges.length, 0);                                           // after the init loop: 8 singletons
});
