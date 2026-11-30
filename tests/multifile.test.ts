import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace, RunnerError, discoverSiblings, userFilePath, type RunnerConfig } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { interpret } from "../core/adapters/index.ts";
import { cfg } from "./helpers.ts";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-multi-"));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
let n = 0;
/** A fresh project folder with the given files; returns the path of `main` (the file to visualize). */
const project = (files: Record<string, string>, main: string): string => {
  const dir = path.join(base, `p${n++}`); fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, main);
};
const run = (file: string, over: Partial<RunnerConfig> = {}) => runTrace(file, { ...cfg, ...over });
const msg = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof RunnerError ? e.message : String(e); } };

const LIST_H = `#ifndef LIST_H
#define LIST_H
typedef struct Node { int val; struct Node *next; } Node;
Node *push(Node *h, int v);
int sum(Node *h);
#endif
`;
const LIST_C = `#include <stdlib.h>
#include "list.h"
Node *push(Node *h, int v) { Node *n = malloc(sizeof *n); n->val = v; n->next = h; return n; }
int sum(Node *h) { int s = 0; while (h) { s += h->val; h = h->next; } return s; }
`;
const MAIN_C = `#include <stdio.h>
#include "list.h"
int main(void) {
  Node *h = NULL;
  for (int i = 1; i <= 4; i++) h = push(h, i);
  printf("sum=%d\\n", sum(h));
  return 0;
}
`;
const STACK_HPP = `#pragma once
struct SNode { int v; SNode* next; };
class Stack { public: void push(int v); int pop(); bool empty() const { return top == nullptr; } private: SNode* top = nullptr; };
`;
const STACK_CPP = `#include "stack.hpp"
void Stack::push(int v) { top = new SNode{v, top}; }
int Stack::pop() { SNode* t = top; int v = t->v; top = t->next; delete t; return v; }
`;
const MAIN_CPP = `#include <cstdio>
#include "stack.hpp"
int main() { Stack s; for (int i = 0; i < 3; i++) s.push(i); int t = 0; while (!s.empty()) t += s.pop(); std::printf("t=%d\\n", t); return 0; }
`;

test("C project: main.c + list.c + list.h links on demand; the list built in list.c is traced and drawn", async () => {
  const main = project({ "list.h": LIST_H, "list.c": LIST_C, "main.c": MAIN_C }, "main.c");
  const r = await run(main);
  assert.equal(r.programOutput, "sum=10\n"); assert.equal(r.trace.end?.reason, "exited");
  assert.deepEqual(r.linkedFiles, ["list.c"]);
  const h = new History(r.trace), st = h.stateAt(h.steps.findIndex((s) => s.line === 6));      // the printf line: the list is complete
  assert.equal(Object.values(st.objects).filter((o) => o.state === "LIVE").length, 4);
  assert.equal(interpret(st).scenes.find((s) => s.kind === "singly-linked-list")?.nodes.length, 4);
});

test("C++ project: main.cpp + stack.cpp + stack.hpp", async () => {
  const main = project({ "stack.hpp": STACK_HPP, "stack.cpp": STACK_CPP, "main.cpp": MAIN_CPP }, "main.cpp");
  const r = await run(main);
  assert.equal(r.programOutput, "t=3\n"); assert.deepEqual(r.linkedFiles, ["stack.cpp"]);
});

test("a C++ program that calls a C file (extern \"C\") is built with both compilers", async () => {
  const main = project({ "util.c": "int twice(int x) { return 2 * x; }\n", "main.cpp": `#include <cstdio>\nextern "C" int twice(int);\nint main() { std::printf("%d\\n", twice(21)); return 0; }\n` }, "main.cpp");
  const r = await run(main); assert.equal(r.programOutput, "42\n"); assert.deepEqual(r.linkedFiles, ["util.c"]);
});

test("single-file programs are built exactly as before: siblings are not touched (a broken unrelated file next to it does not matter)", async () => {
  const main = project({ "broken.cpp": "this is not C++ {{{\n", "main.cpp": "#include <cstdio>\nint main() { std::printf(\"ok\\n\"); return 0; }\n" }, "main.cpp");
  const r = await run(main); assert.equal(r.programOutput, "ok\n"); assert.deepEqual(r.linkedFiles, []);
});

test("siblings that define main are never linked (several programs in one folder)", async () => {
  const main = project({ "stack.hpp": STACK_HPP, "stack.cpp": STACK_CPP, "main.cpp": MAIN_CPP, "other_homework.cpp": "int main() { return 7; }\n" }, "main.cpp");
  const r = await run(main); assert.equal(r.programOutput, "t=3\n"); assert.deepEqual(r.linkedFiles, ["stack.cpp"]);
});

test("on-demand discovery compiles every candidate: a broken sibling is reported by name; dsv.sources (explicit) avoids it", async () => {
  const files = { "stack.hpp": STACK_HPP, "stack.cpp": STACK_CPP, "main.cpp": MAIN_CPP, "broken.cpp": "int oops( {\n" };
  const main = project(files, "main.cpp");
  const m = await msg(run(main)); assert.match(m, /compilation failed/); assert.match(m, /broken\.cpp/, m);
  const r = await run(main, { extraSources: ["stack.cpp"] });
  assert.equal(r.programOutput, "t=3\n"); assert.deepEqual(r.linkedFiles, ["stack.cpp"]);
});

test("dsv.sources: relative to the file's folder, '*' in a file name, absolute paths; a missing file is named", async () => {
  const main = project({ "a_impl.cpp": "int a() { return 1; }\n", "b_impl.cpp": "int b() { return 2; }\n", "main.cpp": "#include <cstdio>\nint a(); int b();\nint main() { std::printf(\"%d\\n\", a() + b()); return 0; }\n" }, "main.cpp");
  const r = await run(main, { extraSources: ["*_impl.cpp"] }); assert.equal(r.programOutput, "3\n"); assert.deepEqual(r.linkedFiles, ["a_impl.cpp", "b_impl.cpp"]);
  const dir = path.dirname(main);
  assert.equal((await run(main, { extraSources: [path.join(dir, "a_impl.cpp"), "b_impl.cpp"] })).programOutput, "3\n");
  assert.match(await msg(run(main, { extraSources: ["nope.cpp"] })), /nope\.cpp/);
});

test("linkSiblings: false keeps today's behaviour; the link error carries a hint about dsv.sources", async () => {
  const main = project({ "list.h": LIST_H, "list.c": LIST_C, "main.c": MAIN_C }, "main.c");
  const m = await msg(run(main, { linkSiblings: false }));
  assert.match(m, /undefined reference to/); assert.match(m, /dsv\.sources/, m);
});

test("two files that define main: the error says what to do", async () => {
  const main = project({ "main.cpp": "int main() { return 0; }\n", "second.cpp": "int main() { return 1; }\n" }, "main.cpp");
  const m = await msg(run(main, { extraSources: ["second.cpp"] }));
  assert.match(m, /multiple definition of .main./); assert.match(m, /dsv\.sources/, m);
});

test("discoverSiblings: .c/.cc/.cpp/.cxx next to the file, without main (comments and strings do not count), sorted, never the file itself", () => {
  const main = project({
    "main.cpp": "int main() {}\n", "a.cpp": "int a() { return 1; }\n", "b.cc": "int b() { return 2; }\n", "c.c": "int c(void) { return 3; }\n", "d.cxx": "int d() { return 4; }\n",
    "e.h": "int e();\n", "notes.txt": "x\n", "f.cpp": "// int main() {} is in another file\nint f() { return 5; }\n", "g.cpp": 'const char* s = "int main(";\nint g() { return 6; }\n',
    "has_main.cpp": "int  main (int argc, char** argv) { return 0; }\n", ".hidden.cpp": "int h() { return 7; }\n",
  }, "main.cpp");
  assert.deepEqual(discoverSiblings(main).map((p) => path.basename(p)), ["a.cpp", "b.cc", "c.c", "d.cxx", "f.cpp", "g.cpp"]);
});

test("the function/class driver works with sibling files too (the picked file has no main of its own)", async () => {
  const main = project({ "helper.cpp": "int twice(int x) { return 2 * x; }\n", "app.cpp": "#include <cstdio>\nint twice(int);\nint run() { return twice(21); }\n" }, "app.cpp");
  const r = await run(main, { entry: { setup: 'int v = run(); std::printf("v=%d\\n", v);' } });
  assert.equal(r.programOutput, "v=42\n"); assert.deepEqual(r.linkedFiles, ["helper.cpp"]);
});

// --- part B: every user file under the visualized file's folder is traced line by line (file keys = paths relative to that folder) ---
const filesOf = (r: { trace: { steps: { file: string }[] } }) => [...new Set(r.trace.steps.map((s) => s.file))].sort();
const linesIn = (r: { trace: { steps: { file: string; line: number }[] } }, f: string) => [...new Set(r.trace.steps.filter((s) => s.file === f).map((s) => s.line))].sort((a, b) => a - b);

test("code in the other .c file is stepped line by line under its own file key, and its text is shipped with the trace", async () => {
  const main = project({ "list.h": LIST_H, "list.c": LIST_C, "main.c": MAIN_C }, "main.c");
  const r = await run(main);
  assert.deepEqual(filesOf(r), ["list.c", "main"], "no system files, no header without code");
  assert.deepEqual(linesIn(r, "list.c"), [3, 4], "push (line 3) and sum (line 4) were stepped");
  assert.equal(r.sources["list.c"], LIST_C);
  for (const f of filesOf(r)) assert.ok(!f.startsWith("/") && !f.includes(".."), f);
});

test("a header-only class in the student's own header is stepped (file key = the header's name); the STL is not", async () => {
  const LL = `#pragma once
#include <vector>
struct Node { int val; Node* next; };
class LinkedList {
  Node* head = nullptr;
  std::vector<int> seen;
public:
  void push_front(int v) {
    Node* n = new Node{v, head};
    head = n;
    seen.push_back(v);
  }
};
`;
  const main = project({ "LinkedList.h": LL, "main.cpp": `#include "LinkedList.h"\nint main() {\n  LinkedList list;\n  for (int i = 1; i <= 3; i++) list.push_front(i);\n  return 0;\n}\n` }, "main.cpp");
  const r = await run(main);
  assert.deepEqual(filesOf(r), ["LinkedList.h", "main"]);
  assert.deepEqual(linesIn(r, "LinkedList.h").filter((l) => l >= 9 && l <= 11), [9, 10, 11]);
  assert.equal(r.sources["LinkedList.h"], LL);
});

test("a header in a subfolder gets its relative path as key", async () => {
  const main = project({ "main.cpp": `#include "include/util.h"\nint main() {\n  int x = twice(4);\n  return x - 8;\n}\n` }, "main.cpp");
  fs.mkdirSync(path.join(path.dirname(main), "include"));
  fs.writeFileSync(path.join(path.dirname(main), "include", "util.h"), "#pragma once\ninline int twice(int x) {\n  return 2 * x;\n}\n");
  const r = await run(main);
  assert.deepEqual(filesOf(r), ["include/util.h", "main"]); assert.deepEqual(linesIn(r, "include/util.h"), [3, 4], "the body and the closing brace, as gdb steps any function");
});

test("globals are those of the visualized file, also while another file runs; a line with two statements in the other file is split", async () => {
  const LIST2_C = `#include <stdlib.h>
#include "list.h"
static int pushes = 0;
Node *push(Node *h, int v) {
  Node *n = malloc(sizeof *n);
  n->val = v; n->next = h;
  pushes++;
  return n;
}
int sum(Node *h) { int s = 0; while (h) { s += h->val; h = h->next; } return s; }
`;
  const MAIN2_C = MAIN_C.replace("#include \"list.h\"\n", "#include \"list.h\"\nint built = 0;\n").replace("h = push(h, i);", "{ h = push(h, i); built++; }");
  const main = project({ "list.h": LIST_H, "list.c": LIST2_C, "main.c": MAIN2_C }, "main.c");
  const r = await run(main), h = new History(r.trace);
  const inList = h.steps.findIndex((s) => s.file === "list.c" && s.line === 7);
  assert.ok(inList > 0);
  const g = h.stateAt(inList).frames.find((f) => f.fn === "(globals)");
  assert.deepEqual(Object.keys(g?.locals ?? {}), ["built"], "the visualized file's globals, not list.c's");
  assert.ok(r.trace.steps.some((s) => s.file === "list.c" && s.line === 6 && (s.sub ?? 0) > 0), "the two statements on list.c:6 are sub-steps");
});

test("schema v6 is written; the driver keeps its key", async () => {
  const main = project({ "helper.cpp": "int twice(int x) {\n  return 2 * x;\n}\n", "app.cpp": "#include <cstdio>\nint twice(int);\nint run() {\n  return twice(21);\n}\n" }, "app.cpp");
  const r = await run(main, { entry: { setup: "int v = run();" } });
  assert.equal(r.trace.end?.schema, 6);
  assert.deepEqual(filesOf(r), ["driver", "helper.cpp", "main"]);
});

test("userFilePath: main is the file, driver has none, other keys stay inside the file's folder", () => {
  assert.equal(userFilePath("/w/p/main.c", "main"), "/w/p/main.c"); assert.equal(userFilePath("/w/p/main.c", "driver"), undefined);
  assert.equal(userFilePath("/w/p/main.c", "list.c"), "/w/p/list.c"); assert.equal(userFilePath("/w/p/main.c", "include/u.h"), "/w/p/include/u.h");
  assert.equal(userFilePath("/w/p/main.c", "../secret.c"), undefined); assert.equal(userFilePath("/w/p/main.c", "/etc/passwd"), undefined);
});
