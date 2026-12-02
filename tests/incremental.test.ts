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
