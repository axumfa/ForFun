import type { Scene, SEdge, SNode } from "../models/scene.ts";
import { layoutTree } from "./layout.ts";
import { fit } from "./scene-util.ts";

/**
 * Focus + context for big scenes (a view transform applied by the viewer, never by adapters: the adapters' scenes stay complete and their edges
 * stay observed pointers). Nodes that matter at this step stay: those a named pointer or an index marker points at, those created or changed,
 * the `keep` ids (the selection), their neighbours, and the ends of a row / the top of a tree. Every run of other nodes becomes ONE placeholder
 * ("… 45" in a row, "▸ 120" for a subtree), joined by `fold` edges, which are drawn dashed and are not pointers.
 * Rows = scenes whose nodes share one y (lists, arrays, stacks, queues, sequences); trees = `binary-tree` scenes. Others are returned as they are.
 */
export interface FoldOptions { threshold?: number; radius?: number; ends?: number; topLevels?: number; keep?: Iterable<string>; }
export interface Folded { scene: Scene; hidden: number; }
export const FOLD_THRESHOLD = 40;

export function foldScene(s: Scene, o: FoldOptions = {}): Folded {
  const threshold = o.threshold ?? FOLD_THRESHOLD;
  if (s.nodes.length <= threshold) return { scene: s, hidden: 0 };
  const anchors = new Set<string>(o.keep ?? []);
  for (const p of s.pointers) if (p.target) anchors.add(p.target);
  for (const m of s.markers) anchors.add(m.node);
  for (const n of s.nodes) if (n.status === "created" || n.status === "changed") anchors.add(n.id);
  for (const e of s.edges) if (e.changed) { anchors.add(e.from); anchors.add(e.to); }
  if (s.kind === "binary-tree") return foldTree(s, anchors, o.topLevels ?? 3);
  if (new Set(s.nodes.map((n) => n.y)).size === 1) return foldRow(s, anchors, o.radius ?? 2, o.ends ?? 3);
  return { scene: s, hidden: 0 };
}

function foldRow(s: Scene, anchors: Set<string>, radius: number, ends: number): Folded {
  const order = [...s.nodes].sort((a, b) => a.x - b.x), n = order.length;
  const show = new Array<boolean>(n).fill(false);
  for (let i = 0; i < Math.min(ends, n); i++) { show[i] = true; show[n - 1 - i] = true; }
  order.forEach((node, i) => { if (anchors.has(node.id)) for (let k = Math.max(0, i - radius); k <= Math.min(n - 1, i + radius); k++) show[k] = true; });
  const gaps = order.slice(1).map((m, i) => m.x - order[i]!.x).sort((a, b) => a - b), step = gaps[Math.floor(gaps.length / 2)] || 92;
  const linked = s.edges.some((e) => e.kind === "next" || e.kind === "prev");
  const out: SNode[] = [], edges: SEdge[] = [];
  let hidden = 0;
  for (let i = 0; i < n; ) {
    if (show[i]) { out.push({ ...order[i]! }); i++; continue; }
    let j = i; while (j < n && !show[j]) j++;
    const first = order[i]!, cnt = j - i; hidden += cnt;
    const ph: SNode = { id: `${s.id}:fold:${first.id}`, label: `… ${cnt}`, x: 0, y: first.y, w: first.w, h: first.h, shape: "box", status: "unused",
      tip: `${cnt} ${cnt === 1 ? "node" : "nodes"} not shown (no variable points into them and nothing changed there at this step). "Show all" draws them.` };
    if (linked && out.length) edges.push({ id: `${ph.id}:in`, from: out[out.length - 1]!.id, to: ph.id, kind: "fold", directed: true });
    out.push(ph);
    if (linked && j < n) edges.push({ id: `${ph.id}:out`, from: ph.id, to: order[j]!.id, kind: "fold", directed: true });
    i = j;
  }
  const x0 = order[0]!.x;
  out.forEach((node, k) => { node.x = x0 + k * step; });
  const kept = new Set(out.map((m) => m.id));
  const scene: Scene = { ...s, nodes: out, edges: [...s.edges.filter((e) => kept.has(e.from) && kept.has(e.to)), ...edges] };
  fit(scene);
  scene.height = Math.max(scene.height, s.height);
  return { scene, hidden };
}

function foldTree(s: Scene, anchors: Set<string>, topLevels: number): Folded {
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const kids = new Map<string, (string | null)[]>(), parent = new Map<string, string>();
  for (const e of s.edges) {
    if (!byId.has(e.from) || !byId.has(e.to) || parent.has(e.to)) continue;
    const slot = kids.get(e.from) ?? (e.kind === "left" || e.kind === "right" ? [null, null] : []);
    if (e.kind === "left") slot[0] = e.to; else if (e.kind === "right") slot[1] = e.to; else if (e.kind === "child") slot.push(e.to); else continue;
    kids.set(e.from, slot); parent.set(e.to, e.from);
  }
  const roots = s.nodes.filter((n) => !parent.has(n.id)).map((n) => n.id);
  const keep = new Set<string>(), depth = new Map<string, number>();
  const walk = (id: string, d: number) => { depth.set(id, d); if (d < topLevels) keep.add(id); for (const c of kids.get(id) ?? []) if (c) walk(c, d + 1); };
  roots.forEach((r) => walk(r, 0));
  for (const a of anchors) {
    if (!byId.has(a)) continue;
    for (let cur: string | undefined = a; cur !== undefined; cur = parent.get(cur)) keep.add(cur);       // the path from the root
    for (const c of kids.get(a) ?? []) if (c) keep.add(c);                                                // and its children
  }
  const size = (id: string): number => 1 + (kids.get(id) ?? []).reduce((t, c) => t + (c ? size(c) : 0), 0);
  const ph = new Map<string, SNode>();
  const children = (id: string): (string | null)[] => {
    if (ph.has(id)) return [];
    return (kids.get(id) ?? []).map((c) => {
      if (!c || keep.has(c)) return c;
      const pid = `${s.id}:fold:${c}`, cnt = size(c), src = byId.get(c)!;
      if (!ph.has(pid)) ph.set(pid, { id: pid, label: `▸ ${cnt}`, x: 0, y: 0, w: src.w + 8, h: src.h, shape: "box", status: "unused",
        tip: `A subtree of ${cnt} ${cnt === 1 ? "node" : "nodes"} not shown (no variable points into it and nothing changed there at this step). "Show all" draws it.` });
      return pid;
    });
  };
  const L = layoutTree(roots.filter((r) => keep.has(r)).length ? roots.filter((r) => keep.has(r)) : roots.slice(0, 1), children);
  const nodes: SNode[] = [];
  for (const n of s.nodes) if (keep.has(n.id)) { const p = L.pos.get(n.id); if (p) nodes.push({ ...n, x: p.x - n.w / 2, y: p.y - n.h / 2 }); }
  for (const [id, n] of ph) { const p = L.pos.get(id); if (p) nodes.push({ ...n, x: p.x - n.w / 2, y: p.y - n.h / 2 }); }
  const kept = new Set(nodes.map((n) => n.id)), edges: SEdge[] = s.edges.filter((e) => kept.has(e.from) && kept.has(e.to));
  for (const [id] of ph) { const c = id.slice(`${s.id}:fold:`.length), p = parent.get(c); if (p && kept.has(p)) edges.push({ id: `${id}:in`, from: p, to: id, kind: "fold", directed: true }); }
  const hidden = s.nodes.length - nodes.length + ph.size;
  const scene: Scene = { ...s, nodes, edges };
  fit(scene);
  return { scene, hidden };
}
