import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { interpret } from "../core/adapters/index.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-arr-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
/** The scenes at the program's `return` line in main (the structure is complete). */
async function scenesAtReturn(name: string, code: string) {
  const f = path.join(tmp, name); fs.writeFileSync(f, code);
  const r = await runTrace(f, { ...cfg, cCompiler: "gcc" }), h = new History(r.trace), lines = code.split("\n");
  const i = h.steps.findIndex((s) => s.fn === "main" && /^\s*return/.test(lines[s.line - 1] ?? ""));
  assert.ok(i > 0); return interpret(h.stateAt(i)).scenes;
}

test("an array-based stack: cells above `top` are unused (their contents are leftovers, not elements)", async () => {
  const sc = await scenesAtReturn("stack.c", `#include <stdio.h>
#define MAX 8
typedef struct { int items[MAX]; int top; } Stack;
void push(Stack* s, int x) { s->items[++s->top] = x; }
int pop(Stack* s) { return s->items[s->top--]; }
int main(void) {
  Stack s; s.top = -1;
  for (int i = 1; i <= 4; i++) push(&s, i * i);
  int a = pop(&s);
  printf("%d %d\\n", a, s.top);
  return 0;
}
`);
  const st = sc.find((s) => s.kind === "stack")!;
  assert.ok(st, sc.map((s) => s.kind).join(","));
  assert.deepEqual(st.nodes.map((n) => n.status === "unused"), [false, false, false, true, true, true, true, true], "top = 2: cells 3..7 unused");
  assert.deepEqual(st.nodes.slice(0, 3).map((n) => n.label), ["1", "4", "9"]);
  assert.ok(st.notes.some((t) => /above 'top' = 2/.test(t)), st.notes.join(" | "));
});

test("a heap array owned through a pointer member: its sibling `size` bounds the used cells, and the owner's type name (MinHeap) makes it a heap", async () => {
  const sc = await scenesAtReturn("minheap.cpp", `#include <cstdio>
class MinHeap {
  int* arr; int cap; int size;
  void up(int i) { while (i > 0 && arr[(i - 1) / 2] > arr[i]) { int p = (i - 1) / 2; int t = arr[p]; arr[p] = arr[i]; arr[i] = t; i = p; } }
public:
  MinHeap(int c) : arr(new int[c]), cap(c), size(0) {}
  void insert(int v) { arr[size] = v; up(size); size++; }
  int top() const { return arr[0]; }
};
int main() {
  MinHeap h(8);
  int vals[5] = {9, 4, 7, 1, 8};
  for (int i = 0; i < 5; i++) h.insert(vals[i]);
  std::printf("%d\\n", h.top());
  return 0;
}
`);
  const hp = sc.find((s) => s.title.includes("h.arr"))!;
  assert.ok(hp, sc.map((s) => s.title).join(" | "));
  assert.equal(hp.kind, "heap");
  const cells = hp.nodes.filter((n) => n.shape === "cell");
  assert.deepEqual(cells.map((n) => n.status === "unused"), [false, false, false, false, false, true, true, true]);
  assert.equal(hp.nodes.filter((n) => n.shape === "circle").length, 5, "the tree has the 5 elements, not the unused cells");
  assert.ok(hp.notes.some((t) => /Min-heap property holds/.test(t)), hp.notes.join(" | "));
});
