import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { cfg, root } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-inc-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const src = (name: string, code: string) => { const p = path.join(tmp, name); fs.writeFileSync(p, code); return p; };
/** Runs with the given DSV_* test hooks set. A hook is always given a value of the same length in compared runs: the environment's size shifts the stack. */
async function withEnv<T>(env: Record<string, string>, f: () => Promise<T>): Promise<T> {
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return await f(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test("the structure walk is iterative: a 300-node chain is read with a Python recursion limit of 200 (the old recursive walk needed ~900 frames)", async () => {
  const f = src("chain.cpp", `struct Node { int val; Node* next; };
int main() {
  Node* head = nullptr;
  for (int i = 0; i < 300; i++) {
    head = new Node{i, head};
  }
  return head->val - 299;
}
`);
  const r = await withEnv({ DSV_TEST_RECURSION_LIMIT: "200" }, () => runTrace(f, cfg));
  assert.equal(r.trace.end?.reason, "exited", `${r.trace.end?.reason}: ${r.trace.end?.message}`); assert.equal(r.trace.end?.exitCode, 0);
  const h = new History(r.trace), st = h.stateAt(h.length - 1);
  assert.equal(Object.values(st.objects).filter((o) => o.state === "LIVE").length, 300);
});

test("cached objects are re-read when they change: a write through an alias, the text behind a char* (the object's own bytes unchanged), a pointee freed", async () => {
  const code = `struct N { int v; N* next; };
struct S { const char* name; };
int main() {
  char buf[8] = "abc";
  N* b = new N{2, nullptr};
  N* a = new N{1, b};
  S* s = new S{buf};
  N* alias = a;
  alias->v = 10;
  buf[0] = 'X';
  delete b;
  int r = a->v;
  return r - 10;
}
`;
  const lines = code.split("\n"), at = (h: History, text: string) => h.steps.findIndex((s) => s.line === lines.findIndex((l) => l.includes(text)) + 1);
  const r = await runTrace(src("cache.cpp", code), cfg), h = new History(r.trace);
  const obj = (i: number, local: string) => { const st = h.stateAt(i), p = st.frames[0]!.locals[local] as { ptr: string }; return st.objects[p.ptr]!.fields as Record<string, { kind?: string; str?: string } | number>; };
  assert.equal(obj(at(h, "buf[0] = 'X';"), "a").v, 10, "write through the alias");
  assert.equal((obj(at(h, "delete b;"), "s").name as { str?: string }).str, "Xbc", "text behind the char* changed");
  assert.equal((obj(at(h, "int r = a->v;"), "a").next as { kind?: string }).kind, "freed", "a->next now points to a freed block");
});

test("the cache never changes what is recorded: the heap at every step, and the steps, are identical with and without it", async () => {
  // Compares what the cache can affect (heap objects; locals are never cached). Whole traces are not compared: an uninitialised local can hold
  // random bytes that differ between two runs (seen on ubuntu-latest: a range-for's hidden __for_range._M_len).
  const heapAt = (t: Parameters<typeof JSON.stringify>[0] & { steps: unknown[] }) => { const h = new History(t as never); return Array.from({ length: h.length }, (_, i) => JSON.stringify(h.stateAt(i).objects)); };
  const where = (t: { steps: { file: string; line: number; sub?: number }[] }) => t.steps.map((s) => `${s.file}:${s.line}:${s.sub ?? ""}`);
  for (const ex of ["linked-lists/singly.cpp", "linked-lists/malloc_list.cpp", "linked-lists/doubly.cpp", "binary-trees/bst.cpp", "binary-trees/shared_tree.cpp",
    "hash-tables/chained.cpp", "graphs/dfs_ptr.cpp", "stl/map.cpp", "c/strings_matrix.c", "c/hash.c"]) {
    const f = path.join(root, "examples", ex);
    const cached = await withEnv({ DSV_NO_CACHE: "0" }, () => runTrace(f, cfg)), fresh = await withEnv({ DSV_NO_CACHE: "1" }, () => runTrace(f, cfg));
    assert.deepEqual(where(cached.trace), where(fresh.trace), ex);
    assert.deepEqual(heapAt(cached.trace), heapAt(fresh.trace), ex);
  }
});

test("stops where only object bytes changed are patched, and stops where only locals moved reuse the table: same heap and heap events (in order) as without the cache", async () => {
  const f = src("patch.cpp", `#include <utility>
struct Node { int val; Node* next; };
struct Box { int n; Node* first; };
int main() {
  Node* head = nullptr;
  for (int i = 0; i < 30; i++) {
    head = new Node{i, head};
  }
  Box* box = new Box{0, head};
  Node* p = head;
  while (p) {
    p->val *= 2;
    box->n++;
    p = p->next;
  }
  Node* a = head;
  Node* b = head->next;
  int t = a->val;
  a->val = b->val;
  b->val = t;
  std::swap(a->val, head->next->next->val);
  std::swap(box->n, a->val);
  for (Node* q = head; q != nullptr; q = q->next) {
    q->val += 1;
  }
  return 0;
}
`);
  const heapEvents = (t: { steps: { events: { type: string }[] }[] }) => t.steps.map((s) => JSON.stringify(s.events.filter((e) => e.type !== "local_changed")));
  const heapAt = (t: never) => { const h = new History(t); return Array.from({ length: h.length }, (_, i) => JSON.stringify(h.stateAt(i).objects)); };
  const cached = await withEnv({ DSV_NO_CACHE: "0" }, () => runTrace(f, cfg)), fresh = await withEnv({ DSV_NO_CACHE: "1" }, () => runTrace(f, cfg));
  for (const r of [cached, fresh]) { assert.equal(r.trace.end?.reason, "exited", r.trace.end?.message); assert.equal(r.trace.end?.exitCode, 0); }
  const sn = cached.trace.end!.snapshots!;
  assert.ok(sn.patched >= 30, `patched ${JSON.stringify(sn)}`);                   // p->val *= 2 and box->n++ (two objects: only with the walk order unchanged), the swap, q->val += 1
  assert.ok(sn.reused >= 30, `reused ${JSON.stringify(sn)}`);                     // p = p->next, loop headers
  assert.deepEqual(fresh.trace.end!.snapshots, { reused: 0, patched: 0, allocPatched: 0, walked: fresh.trace.steps.length + (fresh.trace.end!.subStep?.dropped ?? 0) }, "the reference walks every stop");
  const two = cached.trace.steps.findIndex((s) => s.events.filter((e) => e.type === "field_changed").length >= 2);
  assert.ok(two > 0, "a std::swap (library code, one step) changes two objects at one stop");
  assert.deepEqual(heapEvents(cached.trace), heapEvents(fresh.trace));
  assert.deepEqual(heapAt(cached.trace as never), heapAt(fresh.trace as never));
});

test("relinking stops (tail->next = n, unlinking, a cycle, a pointer of another type) give the same heap and heap events as without the cache", async () => {
  const f = src("relink.cpp", `struct Node { int val; Node* next; };
struct Base { int k; };
struct Derived : Base { int extra; Base* peer; };
int main() {
  Node* head = new Node{0, nullptr};
  Node* tail = head;
  for (int i = 1; i < 20; i++) {
    Node* n = new Node{i, nullptr};
    tail->next = n;
    tail = n;
  }
  Node* mid = head->next->next;
  head->next = mid->next;
  mid->next->next = head;
  mid->val = 77;
  Derived* d1 = new Derived{};
  Derived* d2 = new Derived{};
  d1->peer = d2;
  d2->peer = d1;
  Base* bp = d1;
  bp->k = 5;
  d1->extra = 6;
  return 0;
}
`);
  const heapEvents = (t: { steps: { events: { type: string }[] }[] }) => t.steps.map((s) => JSON.stringify(s.events.filter((e) => e.type !== "local_changed")));
  const heapAt = (t: never) => { const h = new History(t); return Array.from({ length: h.length }, (_, i) => JSON.stringify(h.stateAt(i).objects)); };
  const cached = await withEnv({ DSV_NO_CACHE: "0" }, () => runTrace(f, cfg)), fresh = await withEnv({ DSV_NO_CACHE: "1" }, () => runTrace(f, cfg));
  for (const r of [cached, fresh]) { assert.equal(r.trace.end?.reason, "exited", r.trace.end?.message); assert.equal(r.trace.end?.exitCode, 0); }
  assert.ok(cached.trace.end!.snapshots!.patched >= 19, JSON.stringify(cached.trace.end!.snapshots));   // tail->next = n
  assert.deepEqual(heapEvents(cached.trace), heapEvents(fresh.trace));
  assert.deepEqual(heapAt(cached.trace as never), heapAt(fresh.trace as never));
});

test("allocation stops (push a new node, delete one, reuse its address, free a block still pointed to, realloc, a pointer of another type, malloc never typed) give the same heap and heap events as without the cache", async () => {
  const f = src("alloc.cpp", `#include <cstdlib>
struct Node { int val; Node* next; };
struct Base { int k; };
struct Derived : Base { int extra; Base* peer; };
int main() {
  Node* head = nullptr;
  for (int i = 0; i < 15; i++) {
    Node* n = new Node{i, nullptr};
    n->next = head;
    head = n;
  }
  Node* keep = head->next;
  Node* d = head;
  head = head->next;
  delete d;
  Node* again = new Node{99, head};
  delete keep->next;
  keep->next = nullptr;
  int* arr = (int*)malloc(4 * sizeof(int));
  arr[0] = 1;
  arr = (int*)realloc(arr, 64 * sizeof(int));
  void* raw = malloc(16);
  free(raw);
  Base* b = new Derived{};
  Derived* dd = static_cast<Derived*>(b);
  dd->peer = b;
  dd->extra = 3;
  delete dd;
  while (again) {
    Node* x = again;
    again = again->next;
    delete x;
  }
  free(arr);
  return 0;
}
`);
  const heapEvents = (t: { steps: { events: { type: string }[] }[] }) => t.steps.map((s) => JSON.stringify(s.events.filter((e) => e.type !== "local_changed")));
  const heapAt = (t: never) => { const h = new History(t); return Array.from({ length: h.length }, (_, i) => JSON.stringify(h.stateAt(i).objects)); };
  const cached = await withEnv({ DSV_NO_CACHE: "0" }, () => runTrace(f, cfg)), fresh = await withEnv({ DSV_NO_CACHE: "1" }, () => runTrace(f, cfg));
  for (const r of [cached, fresh]) { assert.equal(r.trace.end?.reason, "exited", r.trace.end?.message); assert.equal(r.trace.end?.exitCode, 0); }
  const sn = cached.trace.end!.snapshots!;
  assert.ok((sn.allocPatched ?? 0) >= 17, JSON.stringify(sn));      // 15 pushes, delete d, the delete loop (each `new`/`delete` stop without a full walk)
  assert.ok(sn.walked >= 1, JSON.stringify(sn));             // the first stops, realloc, delete keep->next (two objects change: walk)
  assert.deepEqual(heapEvents(cached.trace), heapEvents(fresh.trace));
  assert.deepEqual(heapAt(cached.trace as never), heapAt(fresh.trace as never));
});

test("the heap byte layout follows new/free incrementally (a block far away, a freed middle block, a reused address with the same bytes, a nested make_shared block): same heap as without the cache", async () => {
  const f = src("layout.cpp", `#include <cstdlib>
#include <memory>
struct Node { int val; Node* next; };
int main() {
  Node* a = new Node{1, nullptr};
  char* gap = (char*)malloc(4000);
  gap[0] = 'x';
  Node* b = new Node{2, a};
  free(gap);
  Node* c = new Node{3, b};
  b->next = nullptr;
  delete a;
  Node* d = new Node{1, nullptr};
  d->next = c;
  auto sp = std::make_shared<Node>();
  sp->val = 9;
  Node* e = new Node{5, d};
  e->val = 6;
  delete b;
  c->next = e;
  sp.reset();
  Node* g = new Node{7, c};
  g->next->val = 8;
  return 0;
}
`);
  const heapEvents = (t: { steps: { events: { type: string }[] }[] }) => t.steps.map((s) => JSON.stringify(s.events.filter((e) => e.type !== "local_changed")));
  const heapAt = (t: never) => { const h = new History(t); return Array.from({ length: h.length }, (_, i) => JSON.stringify(h.stateAt(i).objects)); };
  const cached = await withEnv({ DSV_NO_CACHE: "0" }, () => runTrace(f, cfg)), fresh = await withEnv({ DSV_NO_CACHE: "1" }, () => runTrace(f, cfg));
  for (const r of [cached, fresh]) { assert.equal(r.trace.end?.reason, "exited", r.trace.end?.message); assert.equal(r.trace.end?.exitCode, 0); }
  assert.ok((cached.trace.end!.snapshots!.allocPatched ?? 0) >= 4, JSON.stringify(cached.trace.end!.snapshots));
  assert.deepEqual(heapEvents(cached.trace), heapEvents(fresh.trace));
  assert.deepEqual(heapAt(cached.trace as never), heapAt(fresh.trace as never));
});

test("pointers into a block are resolved by its start: interior pointer, freed block, a smaller block reusing the address of a freed one", async () => {
  const code = `int main() {
  int* a = new int[8];
  int* mid = a + 3;
  delete[] a;
  char* c = new char[26];
  int* far = a + 7;
  c[0] = 'x';
  delete[] c;
  return 0;
}
`;
  const lines = code.split("\n"), at = (h: History, text: string) => h.steps.findIndex((s) => s.line === lines.findIndex((l) => l.includes(text)) + 1);
  const r = await runTrace(src("interior.cpp", code), cfg), h = new History(r.trace);
  assert.equal(r.trace.end?.reason, "exited", r.trace.end?.message);
  const ptr = (i: number, local: string) => h.stateAt(i).frames[0]!.locals[local] as { ptr: string; kind: string; obj?: string; offset?: number };
  const a = ptr(at(h, "delete[] a;"), "a"), mid = ptr(at(h, "delete[] a;"), "mid");
  assert.equal(mid.kind, "object"); assert.equal(mid.obj, a.obj); assert.equal(mid.offset, 12, "interior pointer: the int[8] block, 12 bytes in");
  assert.equal(ptr(at(h, "char* c = new char[26];"), "mid").kind, "freed", "after delete[] the block is freed");
  const i = at(h, "c[0] = 'x';"), c = ptr(i, "c"), m2 = ptr(i, "mid"), far = ptr(i, "far");
  assert.equal(c.ptr, a.ptr, "premise: glibc gives the 26-byte block the freed 32-byte block's address (same size class)");
  assert.equal(m2.kind, "object"); assert.equal(m2.obj, c.obj); assert.equal(m2.offset, 12, "12 bytes in: inside the live 26-byte block (live wins over freed)");
  // One record per address: the new block replaces the freed one at the same address, so the freed block's tail belongs to no known block.
  assert.equal(far.kind, "unresolved", "28 bytes in: past the 26-byte block; the freed 32-byte record at that address is gone"); assert.equal(far.obj, undefined);
});
