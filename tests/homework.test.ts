import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { load, stepAt, scenesAt, root, outEdges } from "./helpers.ts";
import type { Scene } from "../core/models/scene.ts";

/**
 * Regression sweep: student-style homework programs (examples/homework). For each one the program must exit normally,
 * print what it prints today, and the visualizer must draw the listed structures at `return 0;` in main.
 * `labels` is the expected prefix of the scene's node labels in scene order (trailing cells may be uninitialised); for a
 * binary tree it is the pre-order walk from the root, because scene order follows allocation order, which is unspecified
 * for nested `new` in one expression (GCC versions differ).
 */
interface Want { kind: string; title?: string; labels: string[] }
const T = (kind: string, labels: (string | number)[], title?: string): Want => ({ kind, title, labels: labels.map(String) });
/** Labels in pre-order from the root of a binary-tree scene (root = the node no left/right edge points at). */
function preorder(s: Scene): string[] {
  const child = new Set(s.edges.filter((e) => e.kind === "left" || e.kind === "right").map((e) => e.to));
  const walk = (id: string | undefined): string[] => {
    if (!id) return [];
    return [s.nodes.find((n) => n.id === id)!.label, ...walk(outEdges(s, id, "left")[0]?.to), ...walk(outEdges(s, id, "right")[0]?.to)];
  };
  return walk(s.nodes.find((n) => !child.has(n.id))?.id);
}
const labelsOf = (s: Scene) => (s.kind === "binary-tree" ? preorder(s) : s.nodes.map((n) => n.label));
const cases: Record<string, { out: string; scenes: Want[] }> = {
  "adj_matrix.cpp": { out: "0 1 2 3 4", scenes: [T("graph", [0, 1, 2, 3, 4], "adjacency matrix"), T("array", ["true", "true", "true", "true", "true"], "seen")] },
  "avl_class.cpp": { out: "30 20 10 25 40 50", scenes: [T("binary-tree", [30, 20, 10, 25, 40, 50])] },
  "bst_delete.cpp": { out: "20 40 60 70 80", scenes: [T("binary-tree", [60, 40, 20, 70, 80])] },
  "bst_parent.cpp": { out: "1 3 6 8 10 14", scenes: [T("binary-tree", [8, 3, 1, 6, 10, 14])] },
  "c_dll_delete.c": { out: "11 22 44 55", scenes: [T("doubly-linked-list", [11, 22, 44, 55])] },
  "c_graph_bfs.c": { out: "0 2 1 4 3", scenes: [T("graph", [0, 1, 2, 3, 4], "adjacency list"), T("queue", [0, 2, 1, 4, 3])] },
  "c_hash_chain.c": { out: "4", scenes: [T("hash-table", [], "5 buckets, 4 entries")] },
  "c_priority_queue.c": { out: "9 5", scenes: [T("heap", [3, 7, 1, 9, 4, 9, 7, 4, 3, 1])] },
  "c_queue_list.c": { out: "5 3 10", scenes: [T("queue", [10, 15, 20])] },
  "c_records.c": { out: "Ada", scenes: [T("array", ['"Ada"', '"Linus"', '"Grace"'])] },
  "c_union_find.c": { out: "0 4 5", scenes: [T("graph", [0, 1, 2, 3, 4, 5, 6], "3 sets")] },
  "circ_queue.c": { out: "1 2 4", scenes: [T("queue", [6, 2, 3, 4, 5])] },
  "circular_list.cpp": { out: "1 2 3 4 5", scenes: [T("singly-linked-list", [1, 2, 3, 4, 5])] },
  "dcircular.c": { out: "1 2 3 4", scenes: [T("doubly-linked-list", [1, 2, 3, 4])] },
  "dijkstra.cpp": { out: "0 3 1 4", scenes: [T("graph", [0, 1, 2, 3], "weighted"), T("array", [0, 3, 1, 4], "dist")] },
  "dll_sentinel.cpp": { out: "10 20 30 40", scenes: [T("doubly-linked-list", [10, 20, 30, 40])] },
  "dynarray_realloc.c": { out: "5 8 50", scenes: [T("array", [10, 20, 30, 40, 50], "v.data")] },
  "expr_tree.cpp": { out: "20", scenes: [T("binary-tree", ["*", "+", 2, 3, 4])] },
  "graph_class.cpp": { out: "0 1 3 2 4", scenes: [T("graph", [0, 1, 2, 3, 4], "g.adj")] },
  "grid_bfs.cpp": { out: "4", scenes: [T("array", [".", "#", ".", ".", ".", ".", "#", ".", "."], "grid"), T("array", [0, -1, 4, 1, 2, 3, -1, 3, 4], " d")] },
  "hash_chain_stl.cpp": { out: "3 4", scenes: [T("array", ["∅", "∅", "∅"], "t.buckets")] },
  "level_order.cpp": { out: "1 2 3 4 5", scenes: [T("binary-tree", [1, 2, 4, 3, 5])] },
  "linked_stack.c": { out: "3 2 2", scenes: [T("stack", [2, 1])] },
  "map_graph.cpp": { out: "4", scenes: [T("map", [1, 2, 3]), T("graph", [1, 2, 3, 4], "adjacency map")] },
  "memo_fib.cpp": { out: "55", scenes: [T("array", [0, 0, 1, 2, 3, 5, 8, 13, 21, 34, 55], "memo")] },
  "merge_sort.cpp": { out: "1 2 3 5 6 9", scenes: [T("array", [1, 2, 3, 5, 6, 9], "Array a")] },
  "min_heap_class.cpp": { out: "1 5", scenes: [T("heap", [9, 4, 8, 1, 7, 1, 4, 7, 9, 8])] },
  "polynomial.c": { out: "5x^3 3x^2 6x^1 1x^0", scenes: [T("singly-linked-list", [3, 2, 1, 5, 4, 5, 3, 6, 1])] },
  "probe_hash.c": { out: "0:-1 1:-1 2:-1 3:3 4:-1 5:17 6:-1", scenes: [T("array", [0, 0, 0, 3, 10, 17, 0], "table")] },
  "queue_two_stacks.cpp": { out: "1 1 3", scenes: [T("stack", [5], "q.in"), T("stack", [4, 3, 2], "q.out")] },
  "reverse_list.cpp": { out: "5 4 3 2 1", scenes: [T("singly-linked-list", [5, 4, 3, 2, 1])] },
  "stack_array_struct.c": { out: "16 2", scenes: [T("stack", [1, 4, 9, 16], "s.items")] },
  "stack_template.cpp": { out: "40", scenes: [T("stack", [10, 20, 30], "s.items")] },
  "std_list_sort.cpp": { out: "1 2 4 5 9", scenes: [T("sequence", [1, 2, 4, 5, 9])] },
  "string_map.cpp": { out: "cat:2 hat:1 the:3", scenes: [T("map", ['"cat"', '"hat"', '"the"'])] },
  "string_nodes.cpp": { out: "Hey Jude Imagine Yesterday", scenes: [T("singly-linked-list", ['"Hey Jude"', '"Imagine"', '"Yesterday"'])] },
  "student_records.c": { out: "Bo:10 Cy:20 Ana:30", scenes: [T("singly-linked-list", [10, 20, 30])] },
  "template_list.cpp": { out: "4 8 15 16", scenes: [T("singly-linked-list", [4, 8, 15, 16])] },
  "trie.cpp": { out: "3", scenes: [T("trie", ["root"])] },
  "umap_vec.cpp": { out: "2 2", scenes: [T("unordered", [])] },
  "union_find.cpp": { out: "0 4", scenes: [T("graph", [0, 1, 2, 3, 4, 5], "2 sets")] },
  "unique_list.cpp": { out: "1 2 3", scenes: [T("singly-linked-list", [1, 2, 3])] },
};

test("every homework example has an expectation", () => {
  const files = fs.readdirSync(path.join(root, "examples", "homework")).filter((f) => /\.(c|cpp)$/.test(f)).sort();
  assert.deepEqual(files, Object.keys(cases).sort());
});

for (const [file, want] of Object.entries(cases)) {
  test(`homework ${file}: exits, prints its result, draws its structures`, async () => {
    const l = await load(`homework/${file}`);
    assert.equal(l.end?.reason, "exited", `end: ${JSON.stringify(l.end)}`);
    assert.equal(l.output.trim(), want.out);
    const { scenes } = scenesAt(l, stepAt(l, "return 0;"));
    const dump = () => scenes.map((s) => `[${s.kind}] ${s.title}: ${s.nodes.map((n) => n.label).join(",")}`).join("\n");
    for (const w of want.scenes) {
      const sc = scenes.find((s) => s.kind === w.kind && (!w.title || s.title.includes(w.title)));
      assert.ok(sc, `no ${w.kind} scene${w.title ? ` titled *${w.title}*` : ""}; scenes:\n${dump()}`);
      assert.deepEqual(labelsOf(sc).slice(0, w.labels.length), w.labels, `scene ${sc.title}`);
    }
    for (const s of scenes) assert.doesNotMatch(`${s.title} ${s.nodes.map((n) => n.label).join(" ")}`, /\b_M_|_Bit_type|__gnu_cxx/, s.title);
  });
}
