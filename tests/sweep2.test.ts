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

test("an adjacency map (map<int, vector<int>>, unordered_map<string, vector<string>>) is also drawn as a graph; a map of other lists is not", async () => {
  const sc = await scenesAtReturn("mapgraph.cpp", `#include <map>
#include <string>
#include <unordered_map>
#include <vector>
int main() {
  std::map<int, std::vector<int>> adj;
  adj[1].push_back(2); adj[1].push_back(3); adj[2].push_back(4); adj[3].push_back(4);
  std::unordered_map<std::string, std::vector<std::string>> friends;
  friends["ann"].push_back("bo"); friends["bo"].push_back("ann");
  std::map<int, std::vector<int>> grades;
  grades[1].push_back(90); grades[1].push_back(85);
  return (int)adj.size() + (int)friends.size() + (int)grades.size() - 6;
}
`);
  const edgesOf = (s: { edges: { from: string; to: string }[] }) => s.edges.map((e) => `${e.from.split(".v:")[1]}>${e.to.split(".v:")[1]}`).sort();
  const g = sc.find((s) => s.kind === "graph" && s.title.includes("adj"))!;
  assert.ok(g, sc.map((s) => s.title).join(" | "));
  assert.match(g.title, /adjacency map/);
  assert.deepEqual(g.nodes.map((n) => n.label), ["1", "2", "3", "4"], "keys, then neighbours that are not keys");
  assert.deepEqual(edgesOf(g), ["1>2", "1>3", "2>4", "3>4"]); assert.ok(g.edges.every((e) => e.directed));
  const f = sc.find((s) => s.kind === "graph" && s.title.includes("friends"))!;
  assert.ok(f, "every neighbour is a key: a graph whatever the name");
  assert.equal(f.edges.length, 1); assert.equal(f.edges[0]!.directed, false, "both directions: one undirected edge");
  assert.ok(!sc.some((s) => s.kind === "graph" && s.title.includes("grades")), "90 and 85 are not keys and the name is not a graph's");
  assert.ok(sc.some((s) => s.kind === "map" && s.title.includes("adj")), "the map itself is still shown");
});

test("char fields of nodes are characters: an expression tree shows its operators, a Huffman tree its symbols (internal NUL nodes show the frequency)", async () => {
  const sc = await scenesAtReturn("charfields.cpp", `#include <cstdint>
struct Expr { char op; int val; Expr* left; Expr* right; };
struct Huff { char ch; int freq; Huff* left; Huff* right; };
struct Small { std::uint8_t h; Small* next; };
int main() {
  Expr* e = new Expr{'*', 0, new Expr{'+', 0, new Expr{0, 2, nullptr, nullptr}, new Expr{0, 3, nullptr, nullptr}}, new Expr{0, 4, nullptr, nullptr}};
  Huff* h = new Huff{0, 5, new Huff{'a', 2, nullptr, nullptr}, new Huff{'b', 3, nullptr, nullptr}};
  Small* s = new Small{65, nullptr};
  return e->op + h->freq + s->h > 0 ? 0 : 1;
}
`);
  const tree = (name: string) => sc.find((x) => x.kind === "binary-tree" && x.title.includes(name))!;
  assert.deepEqual(tree("Expr").nodes.map((n) => n.label).sort(), ["*", "+", "2", "3", "4"]);
  assert.deepEqual(tree("Huff").nodes.map((n) => n.label).sort(), ["5", "a", "b"]);
  assert.ok(tree("Expr").nodes.some((n) => /op='\+'/.test(n.sub ?? "") || n.label === "+"));
  const small = sc.flatMap((x) => x.nodes).find((n) => n.addr && /Small/.test(sc.find((x) => x.nodes.includes(n))!.title));
  assert.equal(small?.label, "65", "a uint8_t is a number, not 'A'");
});
