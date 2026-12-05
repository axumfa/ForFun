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

test("a circular-buffer queue (front + count): only the cells front..front+count-1 (wrapping) are elements; dequeued leftovers are unused", async () => {
  const sc = await scenesAtReturn("circq.c", `#include <stdio.h>
#define CAP 5
typedef struct { int data[CAP]; int front, rear, count; } Queue;
void enqueue(Queue* q, int x) { q->data[q->rear] = x; q->rear = (q->rear + 1) % CAP; q->count++; }
int dequeue(Queue* q) { int x = q->data[q->front]; q->front = (q->front + 1) % CAP; q->count--; return x; }
int main(void) {
  Queue q = {{0}, 0, 0, 0};
  for (int i = 1; i <= 4; i++) enqueue(&q, i);
  int a = dequeue(&q), b = dequeue(&q);
  enqueue(&q, 5); enqueue(&q, 6);
  printf("%d %d %d\\n", a, b, q.count);
  return 0;
}
`);
  const qs = sc.find((s) => s.kind === "queue")!;
  assert.ok(qs, sc.map((s) => s.kind).join(","));
  assert.deepEqual(qs.nodes.map((n) => n.label), ["6", "2", "3", "4", "5"]);
  assert.deepEqual(qs.nodes.map((n) => n.status === "unused"), [false, true, false, false, false], "front = 2, count = 4: cells 2,3,4,0 are the queue; 1 holds a dequeued 2");
  assert.ok(qs.notes.some((t) => /front.*count/.test(t)), qs.notes.join(" | "));
});

test("containers inside cells (hash buckets as std::list<pair<string,int>>) show their first entries and size, all entries on hover", async () => {
  const sc = await scenesAtReturn("buckets.cpp", `#include <list>
#include <string>
#include <utility>
#include <vector>
int main() {
  std::vector<std::list<std::pair<std::string, int>>> buckets(3);
  buckets[1].push_back({"ab", 1}); buckets[1].push_back({"ba", 2}); buckets[1].push_back({"cd", 3});
  return (int)buckets.size() - 3;
}
`);
  const v = sc.find((s) => s.title === "Vector buckets")!;
  assert.ok(v, sc.map((s) => s.title).join(" | "));
  const [b0, b1] = v.nodes;
  assert.equal(b0!.label, "∅"); assert.equal(b0!.sub, "list (0)");
  assert.equal(b1!.sub, "list (3)"); assert.match(b1!.label, /^\{?"ab"/);
  assert.match(b1!.tip ?? "", /"ab".*1.*"ba".*2.*"cd".*3/);
});
