import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTrace } from "../extension/src/execution/runner.ts";
import { History } from "../core/snapshots/history.ts";
import { interpret } from "../core/adapters/index.ts";
import { cfg } from "./helpers.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsv-sw2-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
/** The scenes at the program's `return` line in main (the structure is complete). */
async function scenesAtReturn(name: string, code: string) {
  const f = path.join(tmp, name); fs.writeFileSync(f, code);
  const r = await runTrace(f, { ...cfg, cCompiler: "gcc" }), h = new History(r.trace), lines = code.split("\n");
  const i = h.steps.findIndex((s) => s.fn === "main" && /^\s*return/.test(lines[s.line - 1] ?? ""));
  assert.ok(i > 0); return interpret(h.stateAt(i)).scenes;
}

test("a grid of chars (vector<vector<char>>, char[3][3]) shows characters, not their codes", async () => {
  const sc = await scenesAtReturn("grid.cpp", `#include <vector>
int main() {
  std::vector<std::vector<char>> grid = {{'.', '#'}, {'#', '.'}};
  char board[2][3] = {{'x', 'o', ' '}, {' ', 'x', 'o'}};
  int n = (int)grid.size() + board[0][0];
  return n > 0 ? 0 : 1;
}
`);
  assert.deepEqual(sc.find((s) => s.title === "2D array grid")!.nodes.map((n) => n.label), [".", "#", "#", "."]);
  assert.deepEqual(sc.find((s) => s.title === "2D array board")!.nodes.map((n) => n.label), ["x", "o", " ", " ", "x", "o"]);
});

test("a trie with a 26-entry children array labels its edges with letters", async () => {
  const sc = await scenesAtReturn("trie.cpp", `struct Trie { Trie* children[26]; bool end; };
void insert(Trie* r, const char* w) { for (; *w; w++) { int c = *w - 'a'; if (!r->children[c]) r->children[c] = new Trie(); r = r->children[c]; } r->end = true; }
int main() {
  Trie* root = new Trie();
  insert(root, "cat"); insert(root, "car"); insert(root, "dog");
  return root->end ? 1 : 0;
}
`);
  const t = sc.find((s) => s.kind === "trie")!;
  assert.deepEqual(t.edges.map((e) => e.label).sort(), ["a", "c", "d", "g", "o", "r", "t"]);
  assert.ok(t.notes.some((n) => /'a' \+ index/.test(n)), t.notes.join(" | "));
});

test("a weighted adjacency list (vector<vector<pair<int,int>>>, Dijkstra homework) is a graph with weights on the edges", async () => {
  const sc = await scenesAtReturn("dijkstra.cpp", `#include <utility>
#include <vector>
int main() {
  std::vector<std::vector<std::pair<int, int>>> g(4);
  g[0].push_back({1, 4}); g[0].push_back({2, 1}); g[2].push_back({1, 2}); g[1].push_back({3, 1});
  return (int)g.size() - 4;
}
`);
  const gr = sc.find((s) => s.kind === "graph")!;
  assert.ok(gr, sc.map((s) => s.title).join(" | "));
  assert.match(gr.title, /weighted adjacency list/);
  const es = gr.edges.map((e) => `${e.from.split(".v")[1]}>${e.to.split(".v")[1]}:${e.label}`).sort();
  assert.deepEqual(es, ["0>1:4", "0>2:1", "1>3:1", "2>1:2"]);
  assert.ok(gr.edges.every((e) => e.directed));
});
