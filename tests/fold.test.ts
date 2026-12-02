import test from "node:test";
import assert from "node:assert/strict";
import { foldScene } from "../core/adapters/fold.ts";
import type { Scene, SNode, SEdge } from "../core/models/scene.ts";

const scene = (kind: Scene["kind"], nodes: SNode[], edges: SEdge[], extra: Partial<Scene> = {}): Scene =>
  ({ id: "s", kind, title: "t", confidence: 1, reason: "", nodes, edges, pointers: [], markers: [], width: 0, height: 0, notes: [], ...extra });
const row = (n: number, w = 56, gap = 92) => Array.from({ length: n }, (_, i): SNode => ({ id: `n${i}`, label: String(i), x: 40 + i * gap, y: 40, w, h: 40, shape: "box", status: "live" }));
const chain = (n: number): SEdge[] => Array.from({ length: n - 1 }, (_, i) => ({ id: `e${i}`, from: `n${i}`, to: `n${i + 1}`, kind: "next", directed: true }));
const noOverlap = (s: Scene) => { const byY = new Map<number, SNode[]>(); for (const n of s.nodes) byY.set(n.y, [...(byY.get(n.y) ?? []), n]);
  for (const ns of byY.values()) { ns.sort((a, b) => a.x - b.x); ns.slice(1).forEach((n, i) => assert.ok(n.x >= ns[i]!.x + ns[i]!.w, `${ns[i]!.id} overlaps ${n.id}`)); } };

test("fold: a small scene is returned as it is", () => {
  const s = scene("singly-linked-list", row(40), chain(40));
  assert.equal(foldScene(s).scene, s); assert.equal(foldScene(s).hidden, 0);
});

test("fold: a 100-node list keeps its ends, what pointers point at and what changed (with neighbours); each hidden run is one '… N' box linked by fold edges", () => {
  const nodes = row(100); nodes[99]!.status = "created";
  const s = scene("singly-linked-list", nodes, chain(100), { pointers: [{ name: "head", target: "n0", state: "live" }, { name: "cur", target: "n50", state: "live" }] });
  const { scene: f, hidden } = foldScene(s);
  assert.deepEqual(f.nodes.map((n) => n.label), ["0", "1", "2", "… 45", "48", "49", "50", "51", "52", "… 44", "97", "98", "99"]);
  assert.equal(hidden, 89);
  const ids = new Set(f.nodes.map((n) => n.id));
  for (const e of f.edges) assert.ok(ids.has(e.from) && ids.has(e.to), `edge ${e.id} into a hidden node`);
  assert.equal(f.edges.filter((e) => e.kind === "fold").length, 4);
  assert.equal(f.edges.filter((e) => e.kind === "next").length, 2 + 4 + 2, "observed next edges between shown nodes are kept");
  assert.deepEqual(f.pointers, s.pointers);
  noOverlap(f); assert.ok(f.width < 1400, String(f.width)); assert.ok(f.width < s.width || s.width === 0);
  assert.equal(s.nodes.length, 100, "the adapter's scene is not modified");
});

test("fold: an array (no edges) keeps the marker's cells; no fold edges are invented", () => {
  const s = scene("array", row(600, 56, 56), [], { markers: [{ name: "i", node: "n300" }] });
  const { scene: f } = foldScene(s);
  assert.deepEqual(f.nodes.map((n) => n.label), ["0", "1", "2", "… 295", "298", "299", "300", "301", "302", "… 294", "597", "598", "599"]);
  assert.equal(f.edges.length, 0); noOverlap(f);
});

test("fold: the selection is kept", () => {
  const s = scene("singly-linked-list", row(80), chain(80));
  assert.ok(foldScene(s, { keep: ["n40"] }).scene.nodes.some((n) => n.id === "n40"));
  assert.ok(!foldScene(s).scene.nodes.some((n) => n.id === "n40"));
});

test("fold: a 255-node tree keeps the top 3 levels and the path to the node a pointer is at; other subtrees become '▸ N' boxes; nothing overlaps", () => {
  const nodes: SNode[] = [], edges: SEdge[] = [];
  for (let i = 1; i <= 255; i++) nodes.push({ id: `t${i}`, label: String(i), x: i * 56, y: 40 + Math.floor(Math.log2(i)) * 76, w: 44, h: 44, shape: "circle", status: "live" });
  for (let i = 1; i <= 127; i++) { edges.push({ id: `l${i}`, from: `t${i}`, to: `t${2 * i}`, kind: "left", directed: true }); edges.push({ id: `r${i}`, from: `t${i}`, to: `t${2 * i + 1}`, kind: "right", directed: true }); }
  const s = scene("binary-tree", nodes, edges, { pointers: [{ name: "cur", target: "t200", state: "live" }] });
  const { scene: f, hidden } = foldScene(s);
  const shown = f.nodes.filter((n) => !n.id.includes(":fold:")).map((n) => Number(n.label)).sort((a, b) => a - b);
  assert.deepEqual(shown, [1, 2, 3, 4, 5, 6, 7, 12, 25, 50, 100, 200], "top 3 levels + the path 1-3-6-12-25-50-100-200 (200 is a leaf)");
  const boxes = f.nodes.filter((n) => n.id.includes(":fold:"));
  assert.equal(boxes.reduce((t, b) => t + Number(b.label.slice(2)), 0) + shown.length, 255, "every node is either shown or counted in a box");
  assert.equal(hidden, 255 - shown.length);
  const ids = new Set(f.nodes.map((n) => n.id));
  for (const e of f.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
  assert.equal(f.edges.filter((e) => e.kind === "fold").length, boxes.length, "one fold edge per box, from its parent");
  noOverlap(f); assert.ok(f.width < s.nodes.length * 56 / 4, String(f.width));
});

test("fold: other scene kinds (a graph) are not folded", () => {
  const s = scene("graph", row(60).map((n, i) => ({ ...n, y: 40 + (i % 3) * 60 })), []);
  assert.equal(foldScene(s).scene, s);
});
