import type { ArrayValue, Value } from "../events/types.ts";
import type { RuntimeState } from "../snapshots/history.ts";
import type { Scene, SNode } from "../models/scene.ts";
import type { Claims, DataStructureAdapter } from "./types.ts";
import { analyzeNodeTypes, charText, collectRoots, isArr, isCharArr, isPtr, isScalar, isStl, isStruct, normType, show, target } from "./analysis.ts";
import { classify, edgeId, mkNode } from "./nodes.ts";
import { layoutCircle, layoutTree } from "./layout.ts";
import { fit, newScene } from "./scene-util.ts";
import { collectStl, compact } from "./stl.ts";

const NAME_FIELD = /^(name|title|word|label)$/i;
const KEY_FIELDS = ["key", "first", "val", "value", "data", "id", "to", "x", "k", "v", "name"];
const clipTo = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
/** Text of one array element. Scalars and pointers as before; a struct/pair shows its key-like field as the label and the other scalar fields below; nested containers are summarised. `tip` has everything. */
export function cellText(e: Value | undefined): { label: string; sub?: string; tip?: string } {
  if (isPtr(e) && e.str !== undefined) return { label: clipTo(JSON.stringify(e.str), 9), tip: `${e.ptr} → ${JSON.stringify(e.str)}` };
  if (isPtr(e) && e.kind === "object") return { label: e.ptr.slice(-4), tip: `${e.ptr} → ${normType(e.to)}` };
  if (isStl(e)) {        // a container inside a cell (hash buckets as std::list): its first entries, its size below, all entries on hover
    const pair = (v: Value) => (isStruct(v) && "first" in v.fields && "second" in v.fields ? `${compact(v.fields.first)}=${compact(v.fields.second)}` : compact(v));
    const one = (x: { key?: Value; value: Value }) => (x.key !== undefined ? `${compact(x.key)}=${compact(x.value)}` : pair(x.value));
    const all = e.entries.map(one), size = e.size >= 0 ? e.size : e.entries.length;
    return { label: size === 0 ? "∅" : clipTo(all.slice(0, 2).join(",") + (size > 2 ? ",…" : ""), 9), sub: `${e.container} (${size})`,
      tip: size === 0 ? `empty ${e.container}` : `${e.container} (${size}): ${all.slice(0, 12).join(", ")}${size > 12 ? ", …" : ""}` };
  }
  if (!isStruct(e)) return isScalar(e) || isPtr(e) || e === null || e === undefined ? { label: show(e) } : { label: clipTo(compact(e), 9), tip: compact(e) };
  const f = Object.entries(e.fields);
  // A record with a name (`struct Student { char name[20]; int id; }`) is known by its name; otherwise the key-like field labels it.
  const named = f.find(([n, v]) => NAME_FIELD.test(n) && ((isCharArr(v) && !!charText(v)) || (isPtr(v) && !!v.str)));
  const pick = named ?? KEY_FIELDS.map((k) => f.find(([n]) => n === k)).find(Boolean) ?? f.find(([, v]) => isScalar(v)) ?? f[0];
  if (!pick) return { label: "{}" };
  const rest = f.filter((x) => x !== pick).map(([, v]) => compact(v)).join(",");
  return { label: clipTo(compact(pick[1]), 7), sub: rest ? clipTo(rest, 9) : undefined, tip: f.map(([k, v]) => `${k}=${compact(v)}`).join(", ") };
}

export interface ArrayRef {
  id: string; label: string; owner?: string; kind: "array" | "vector"; elems: Value[]; elemType: string;
  siblings: Record<string, Value>; capacity?: number; released?: boolean;
  ownerObj?: string;    // heap object this array is a member of (so an adapter that drew that object can skip its pointer arrays)
}
type Src = Pick<RuntimeState, "frames" | "objects">;

/** All array-like storage visible in a state: locals (outermost frame first so owners win over aliases), struct members, heap arrays. */
export function collectArrays(src: Src): ArrayRef[] {
  const refs = new Map<string, ArrayRef>();
  const add = (id: string | undefined, label: string, v: ArrayValue, owner: string | undefined, sib: Record<string, Value>, ownerObj?: string) => {
    const key = id ?? `arr:${label}`;
    if (!refs.has(key)) refs.set(key, { id: key, label, owner, kind: v.kind as "array" | "vector", elems: v.elems, elemType: v.elemType, siblings: sib, capacity: v.capacity, released: v.released, ownerObj });
  };
  const walk = (name: string, v: Value, owner: string | undefined, sib: Record<string, Value>, depth: number) => {
    if (isArr(v)) add(v.addr ? `arr:${v.addr}` : undefined, name, v, owner, sib);
    else if (isStruct(v) && depth < 3) {
      // std::array / stack / queue / priority_queue are one-member wrappers: the storage is the variable itself, not `x._M_elems` / `x.c`.
      const wrap = /^std::(array|priority_queue|stack|queue)</.test(v.type);
      for (const [k, fv] of Object.entries(v.fields)) walk(wrap && (k === "_M_elems" || k === "c") ? name : `${name}.${k}`, fv, v.type, v.fields, depth + 1);
    }
  };
  [...src.frames].reverse().forEach((f, fi) => {
    for (const [k, v] of Object.entries(f.locals)) walk(k, v, undefined, {}, 0);
    void fi;
  });
  // A heap array is named after the variable that owns it (outermost frame wins: `a`, `s.data`), else by type and address.
  const owner = new Map<string, string>();
  for (const r of collectRoots(src, src.objects)) if (r.ptr.kind === "object" && r.ptr.obj && !r.ptr.offset) owner.set(r.ptr.obj, r.name.replace(/@\w+(?=\.|$)/, ""));
  // The struct whose pointer member owns a heap array (`class MinHeap { int* arr; int size; }`): its other members bound the used cells (`size`) and
  // its type names what the array is (a heap). Same order as `owner` (the outermost frame wins); then heap objects that hold such a pointer.
  const holder = new Map<string, { type: string; fields: Record<string, Value> }>();
  const hold = (v: Value | undefined, depth: number) => {
    if (!isStruct(v) || depth > 3) return;
    for (const fv of Object.values(v.fields)) { if (isPtr(fv) && fv.kind === "object" && fv.obj && !fv.offset) holder.set(fv.obj, { type: v.type, fields: v.fields }); else hold(fv, depth + 1); }
  };
  src.frames.forEach((f) => Object.values(f.locals).forEach((v) => hold(v, 0)));
  for (const o of Object.values(src.objects)) if (o.state === "LIVE" && o.fields) for (const fv of Object.values(o.fields)) if (isPtr(fv) && fv.kind === "object" && fv.obj && !fv.offset && !holder.has(fv.obj)) holder.set(fv.obj, { type: o.type, fields: o.fields });
  for (const o of Object.values(src.objects)) {
    if (o.state !== "LIVE") continue;
    const t = o.type.replace(/\[\]$/, "");
    if (o.elems) add(`arr:${o.addr}`, owner.has(o.addr) ? `${owner.get(o.addr)} → ${t}[${o.elems.length}]` : `${t}[${o.elems.length}] @${o.addr}`, { kind: "array", elemType: t, elems: o.elems }, holder.get(o.addr)?.type, holder.get(o.addr)?.fields ?? {});
    for (const [k, v] of Object.entries(o.fields ?? {})) if (isArr(v)) add(v.addr ? `arr:${v.addr}` : `arr:${o.addr}.${k}`, `${t}@${o.addr}.${k}`, v, t, o.fields!, o.addr);
  }
  return [...refs.values()];
}

const BOUND = /^(size|count|len|length|n|cnt|num)$/i, POS = /^(head|tail|front|rear|back|top|first|last|end|cur|curr|pos|idx|index)$/i;
const IDX = /^(i|j|k|idx|index|lo|hi|low|high|mid|l|r|p|q|pos|cur|curr|front|back|head|tail|top|start|stop|pivot)$/i;
const num = (v: Value | undefined): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
const textOf = (r: ArrayRef) => `${r.label} ${r.owner ?? ""}`;
const prevOf = (state: RuntimeState, id: string): ArrayRef | undefined => (state.prev ? collectArrays(state.prev).find((r) => r.id === id) : undefined);

const CHAR_T = /^(signed |unsigned )?char$/;
const isCharType = (t: string) => CHAR_T.test(t.replace(/\bconst\b/g, "").trim());
/** A char cell shows the character ('\\0' for NUL); a non-printable one its code. */
const charLabel = (e: number) => (e === 0 ? "\\0" : e >= 32 && e < 127 ? String.fromCharCode(e) : String(e));

function cells(s: Scene, r: ArrayRef, prev: ArrayRef | undefined, bound: number | null, y: number, idp = ""): SNode[] {
  return r.elems.map((e, i) => {
    const changed = !prev || JSON.stringify(prev.elems[i]) !== JSON.stringify(e);
    const n: SNode = { id: `${s.id}${idp}[${i}]`, ...cellText(e), x: 40 + i * 56, y, w: 56, h: 40, shape: "cell", status: bound !== null && i >= bound ? "unused" : prev && changed ? "changed" : "live", index: i } as SNode;
    if (isPtr(e) && e.kind === "object" && e.obj && !e.offset) { n.ref = e.obj; n.tip = `${e.ptr} → ${e.str !== undefined ? JSON.stringify(e.str) : normType(e.to)}`; }
    if (typeof e === "number" && isCharType(r.elemType)) n.label = charLabel(e);
    return n;
  });
}

function arrayScene(state: RuntimeState, r: ArrayRef, claims: Claims): Scene | null {
  const text = textOf(r);
  const scalars = r.elems.every((e) => isScalar(e) || isStruct(e));          // a heap of ints or of pairs/structs (priority_queue<pair<int,int>>)
  const kind = /heap|priority|pq/i.test(text) && scalars ? "heap" : /queue/i.test(text) ? "queue" : /stack/i.test(text) ? "stack" : "array";
  const sib = Object.entries(r.siblings);
  const hasPos = sib.some(([k]) => POS.test(k));
  const boundE = sib.find(([k, v]) => BOUND.test(k) && num(v) !== null);
  // An array-based stack's `top` is either the index of the top element or the count; both agree that the cells ABOVE it are not elements.
  const topE = kind === "stack" && !boundE ? sib.find(([k, v]) => /^top$/i.test(k) && num(v) !== null) : undefined;
  const bound = boundE && !hasPos ? (boundE[1] as number) : topE ? Math.max(0, (topE[1] as number) + 1) : null;
  const s = newScene(r.id, kind, `${kind === "array" ? (r.kind === "vector" ? "Vector" : "Array") : kind[0]!.toUpperCase() + kind.slice(1)} ${r.label}`, kind === "array" ? 1 : 0.85,
    kind === "array" ? "contiguous storage" : `${kind} inferred from the name '${text.trim()}'`);
  if (r.released) { s.notes.push("Storage was released (container destroyed); contents are not read."); s.nodes = []; fit(s); return s; }
  const prev = prevOf(state, r.id);
  const twoD = r.elems.length > 0 && r.elems.every(isArr);
  if (twoD) {
    (r.elems as ArrayValue[]).forEach((row, ri) => row.elems.forEach((e, ci) => s.nodes.push({ id: `${s.id}[${ri}][${ci}]`, ...cellText(e), ...(typeof e === "number" && isCharType(row.elemType) ? { label: charLabel(e) } : {}), x: 40 + ci * 48, y: 40 + ri * 44, w: 48, h: 40, shape: "cell", status: "live", index: ci } as SNode)));
    s.title = `2D array ${r.label}`; fit(s); return s;
  }
  const base = kind === "heap" ? 0 : 50;
  const row = cells(s, r, prev, bound, kind === "heap" ? 40 + 3 * 76 : base);
  if (kind === "heap") {
    const n = bound !== null ? Math.min(bound, r.elems.length) : r.elems.length;      // only the used cells are heap nodes
    const L = layoutTree(n ? ["0"] : [], (id) => { const i = Number(id); return [2 * i + 1 < n ? String(2 * i + 1) : null, 2 * i + 2 < n ? String(2 * i + 2) : null].filter((x) => x !== null) as string[]; }, 52, 64);
    const maxY = Math.max(0, ...[...L.pos.values()].map((p) => p.y));
    for (const [id, p] of L.pos) {
      const i = Number(id), ch = !prev || JSON.stringify(prev.elems[i]) !== JSON.stringify(r.elems[i]);
      s.nodes.push({ id: `${s.id}.t[${i}]`, label: clipTo(cellText(r.elems[i]).label, 4), tip: cellText(r.elems[i]).tip, x: p.x - 20, y: p.y - 20, w: 40, h: 40, shape: "circle", status: prev && ch ? "changed" : "live", index: i });
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < n) s.edges.push({ id: `${s.id}.t${i}->${c}`, from: `${s.id}.t[${i}]`, to: `${s.id}.t[${c}]`, kind: "child", directed: false });
    }
    row.forEach((c) => { c.y = maxY + 80; });
    const used = r.elems.slice(0, n);
    const bad = used.findIndex((e, i) => i > 0 && typeof e === "number" && typeof used[Math.floor((i - 1) / 2)] === "number" && (used[Math.floor((i - 1) / 2)] as number) > e);
    const badMax = used.findIndex((e, i) => i > 0 && typeof e === "number" && (used[Math.floor((i - 1) / 2)] as number) < e);
    s.notes.push(bad < 0 ? "Min-heap property holds (parent ≤ child)." : badMax < 0 ? "Max-heap property holds (parent ≥ child)." : `Heap property is violated at index ${bad} (may be transient during sift-up/down).`);
  }
  // A circular-buffer queue (`front` + `count`): the elements are the cells front, front+1, ... (wrapping), count of them; the rest are leftovers.
  const frontE = kind === "queue" ? sib.find(([k, v]) => /^(front|head)$/i.test(k) && num(v) !== null) : undefined;
  const countE = kind === "queue" ? sib.find(([k, v]) => /^(count|size|n|len|length|cnt|num)$/i.test(k) && num(v) !== null) : undefined;
  if (frontE && countE && r.elems.length > 0) {
    const L = r.elems.length, f = frontE[1] as number, c = countE[1] as number;
    if (f >= 0 && f < L && c >= 0 && c <= L) {
      const used = new Set(Array.from({ length: c }, (_, k) => (f + k) % L));
      row.forEach((n, i) => { if (!used.has(i)) n.status = "unused"; });
      s.notes.push(`Elements are the ${c} cells from '${frontE[0]}' = ${f} on, wrapping around ('${countE[0]}' = ${c}); the other cells are leftovers.`);
    }
  }
  s.nodes.push(...row);
  // markers: struct siblings first (observed members), then index-like int locals of the innermost frame
  const mk = (name: string, v: Value | undefined) => { const i = num(v); if (i !== null && i >= 0 && i < r.elems.length) s.markers.push({ name, node: `${s.id}[${i}]` }); };
  for (const [k, v] of sib) if (POS.test(k)) mk(k, v);
  const top = state.frames[0];
  if (top) for (const [k, v] of Object.entries(top.locals)) if (IDX.test(k) && !(k in r.siblings)) mk(k, v);
  if (bound !== null) s.notes.push(topE ? `Cells above 'top' = ${topE[1] as number} are unused.` : `Cells beyond '${boundE![0]}' = ${bound} are unused.`);
  if (s.markers.length) s.notes.push("Markers are integer variables/members with index-like names used as positions (heuristic).");
  if (r.kind === "vector" && r.capacity !== undefined) s.notes.push(`size ${r.elems.length}, capacity ${r.capacity}`);
  void claims;
  fit(s); return s;
}

/** A `char[]` member holding text: the node that owns it shows the string itself (label / field), so no separate array scene. */
const isText = (r: ArrayRef): boolean => isCharArr({ kind: "array", elemType: r.elemType, elems: r.elems }) && charText({ kind: "array", elemType: r.elemType, elems: r.elems }) !== null;

export const arrayAdapter: DataStructureAdapter = {
  id: "array",
  canHandle: (state, claims) => collectArrays(state).some((r) => !claims.arrays.has(r.id) && !(r.ownerObj && claims.objects.has(r.ownerObj) && (r.elems.every(isPtr) || isText(r)))),
  interpret(state, claims) {
    const out: Scene[] = [];
    for (const r of collectArrays(state)) {
      if (claims.arrays.has(r.id)) continue;
      // A pointer array inside a node that another adapter drew (graph neighbours, trie children) is already drawn as that node's edges.
      if (r.ownerObj && claims.objects.has(r.ownerObj) && (r.elems.every(isPtr) || isText(r))) continue;
      if (r.elems.length === 0 && !r.released) continue;   // empty containers draw nothing (their size is in the variables panel)
      const s = arrayScene(state, r, claims);
      if (s) { out.push(s); claims.arrays.add(r.id); }
    }
    return out;
  },
};

/** Array (or vector) of pointers to a singly-linked node type → hash table with chaining. */
export const hashAdapter: DataStructureAdapter = {
  id: "hash-table",
  canHandle: (state, claims) => candidates(state, claims).length > 0,
  interpret(state, claims) {
    const out: Scene[] = [];
    for (const { r, nodeType: t } of candidates(state, claims)) {
      const named = /bucket|table|hash|map|set|slot/i.test(textOf(r));
      const s = newScene(r.id, "hash-table", `Hash table ${r.label}`, named ? 0.9 : 0.6,
        named ? `array of ${t.name}* named like a hash table; each bucket is a chain` : `array of ${t.name}* where ${t.name} is a singly linked node: looks like bucket chains`);
      const nextF = t.selfFields[0]!;
      const seen = new Set<string>();
      let entries = 0, maxCol = 0;
      r.elems.forEach((e, i) => {
        s.nodes.push({ id: `${s.id}[${i}]`, label: String(i), sub: isPtr(e) && e.kind === "null" ? "∅" : undefined, x: 40, y: 40 + i * 64, w: 48, h: 40, shape: "cell", status: "live", index: i });
        let cur = target(state, e), col = 0, from = `${s.id}[${i}]`, kind: "bucket" | "next" = "bucket";
        while (cur && cur.state === "LIVE" && !seen.has(cur.addr)) {
          seen.add(cur.addr); entries++;
          s.nodes.push(mkNode(state, t, cur, 130 + col * 110, 40 + i * 64, "box"));
          s.edges.push({ id: edgeId(from, kind, cur.addr), from, to: cur.addr, kind, directed: true });
          from = cur.addr; kind = "next"; col++; maxCol = Math.max(maxCol, col);
          cur = target(state, cur.fields?.[nextF]);
        }
      });
      s.title += ` — ${r.elems.length} buckets, ${entries} entries`;
      s.notes.push("Bucket index shown on the left; chains follow the node's next pointer.");
      claims.arrays.add(r.id); for (const n of s.nodes) if (n.addr) claims.objects.add(n.addr);
      fit(s); out.push(s);
    }
    return out;
  },
};
function candidates(state: RuntimeState, claims: Claims) {
  const types = analyzeNodeTypes(state);
  const out: { r: ArrayRef; nodeType: import("./analysis.ts").NodeType }[] = [];
  for (const r of collectArrays(state)) {
    if (claims.arrays.has(r.id) || r.released || !r.elems.length || !r.elems.every(isPtr)) continue;
    const tn = normType((r.elems[0] as { to?: string }).to);
    const t = types.get(tn);
    if (t && classify(t, state).kind === "singly") out.push({ r, nodeType: t });
  }
  return out;
}

/** vector<vector<int>> / int[N][N]: adjacency list or adjacency matrix → graph. */
export const graphArrayAdapter: DataStructureAdapter = {
  id: "graph-array",
  canHandle: (state, claims) => gcands(state, claims).length > 0,
  interpret(state, claims) {
    const out: Scene[] = [];
    for (const g of gcands(state, claims)) {
      const { r, kind } = g, n = r.elems.length;
      const named = /graph|adj|edge|neigh/i.test(textOf(r));
      const weights = edgeWeights(r, kind);
      const prevR = prevOf(state, r.id);
      const prevEdges = prevR ? edgeSet(prevR, kind) : null;
      const s = newScene(r.id, "graph", `Graph (${kind === "list" ? "adjacency list" : kind === "wlist" ? "weighted adjacency list" : "adjacency matrix"}) ${r.label}`, named ? 0.85 : 0.5,
        named ? `'${r.label}' named like a graph` : `${kind === "list" ? "nested array whose values are all valid vertex indices" : kind === "wlist" ? "nested array of (neighbour, weight) entries with valid vertex indices" : "square 0/1 matrix"}`);
      drawGraph(s, n, weights, prevEdges);
      claims.arrays.add(r.id); out.push(s);
    }
    return out;
  },
};
/** Vertices 0..n-1 on a circle and the edges "u>v" (weight as label); undirected when every edge has its reverse with the same weight. */
function drawGraph(s: Scene, n: number, weights: Map<string, number | undefined>, prevEdges: Set<string> | null): void {
  const edges = new Set(weights.keys());
  const sym = [...edges].every((e) => { const [a, b] = e.split(">").map(Number) as [number, number]; return edges.has(`${b}>${a}`) && weights.get(`${b}>${a}`) === weights.get(e); });
  layoutCircle(n).forEach((p, i) => s.nodes.push({ id: `${s.id}.v${i}`, label: String(i), x: p.x - 20, y: p.y - 20, w: 40, h: 40, shape: "circle", status: "live", index: i }));
  for (const e of edges) {
    const [a, b] = e.split(">").map(Number) as [number, number];
    if (sym && a > b) continue;
    const w = weights.get(e);
    s.edges.push({ id: `${s.id}.${a}>${b}`, from: `${s.id}.v${a}`, to: `${s.id}.v${b}`, kind: "edge", directed: !sym, changed: !!prevEdges && !prevEdges.has(e), ...(w !== undefined ? { label: String(w) } : {}) });
  }
  s.notes.push(sym ? "All edges are symmetric: drawn as undirected." : "Edges are directed.");
  fit(s);
}

/** C-style adjacency list: an array of chain heads (`Edge* adj[N]`, `g->adj`) whose singly linked nodes carry a neighbour field (`to`, `dest`, `v`, ...)
 *  holding a valid vertex index, plus optionally a weight field. Only when the array or the node type is named like a graph: a hash table's chains
 *  can hold small numbers in a `v` field too. The chain nodes are claimed (not drawn again as lists). */
function chainGraph(state: Src, r: ArrayRef, t: import("./analysis.ts").NodeType):
    { neigh: string; weight?: string; weights: Map<string, number | undefined>; nodes: string[] } | null {
  if (!/graph|adj|edge|neigh/i.test(textOf(r)) && !/edge|adj|neigh|arc/i.test(t.name)) return null;
  const neigh = t.scalarFields.find((f) => NEIGH.test(f) && f !== "first");
  if (!neigh) return null;
  const weight = t.scalarFields.find((f) => f !== neigh && WEIGHT.test(f)), n = r.elems.length, nextF = t.selfFields[0]!;
  const weights = new Map<string, number | undefined>(), nodes: string[] = [];
  for (let u = 0; u < n; u++) {
    const seen = new Set<string>();
    for (let cur = target(state as RuntimeState, r.elems[u]); cur && cur.state === "LIVE" && !seen.has(cur.addr); cur = target(state as RuntimeState, cur.fields?.[nextF])) {
      seen.add(cur.addr); nodes.push(cur.addr);
      const v = cur.fields?.[neigh], w = weight ? cur.fields?.[weight] : undefined;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= n) return null;
      weights.set(`${u}>${v}`, typeof w === "number" ? w : undefined);
    }
  }
  return nodes.length ? { neigh, weight, weights, nodes } : null;
}
export const chainGraphAdapter: DataStructureAdapter = {
  id: "graph-chains",
  canHandle: (state, claims) => candidates(state, claims).some(({ r, nodeType }) => chainGraph(state, r, nodeType)),
  interpret(state, claims) {
    const out: Scene[] = [];
    for (const { r, nodeType: t } of candidates(state, claims)) {
      const g = chainGraph(state, r, t);
      if (!g) continue;
      const pr = prevOf(state, r.id), pt = state.prev ? analyzeNodeTypes(state.prev as RuntimeState).get(t.name) : undefined;
      const prev = pr && pt && state.prev ? chainGraph(state.prev, pr, pt) : null;
      const s = newScene(r.id, "graph", `Graph (${g.weight ? "weighted " : ""}adjacency list) ${r.label}`, 0.85,
        `array of ${t.name}* chains; each ${t.name}'s '${g.neigh}' is a valid vertex index${g.weight ? `, '${g.weight}' its weight` : ""}`);
      drawGraph(s, r.elems.length, g.weights, state.prev ? new Set(prev?.weights.keys() ?? []) : null);
      s.notes.push(`Vertex u's edges are the ${t.name} chain in ${r.label.split(" → ")[0]}[u].`);
      claims.arrays.add(r.id); for (const a of g.nodes) claims.objects.add(a);
      out.push(s);
    }
    return out;
  },
};
type GKind = "list" | "matrix" | "wlist";
/** An entry of a weighted adjacency list: std::pair<int, W> (first = neighbour, second = weight) or a struct with a neighbour field and a weight field. */
const NEIGH = /^(first|to|v|dest|dst|node|target|vertex)$/i, WEIGHT = /^(second|w|wt|weight|cost|dist|len|length)$/i;
function wEntry(v: Value): { to: number; w: number } | null {
  if (!isStruct(v)) return null;
  const f = Object.entries(v.fields), to = f.find(([k, x]) => NEIGH.test(k) && typeof x === "number"), w = f.find(([k, x]) => WEIGHT.test(k) && typeof x === "number" && k !== to?.[0]);
  return to && w ? { to: to[1] as number, w: w[1] as number } : null;
}
/** Edges as "u>v"; for a weighted list, also the weight of each (the last one when an edge repeats). */
function edgeSet(r: ArrayRef, kind: GKind): Set<string> { return new Set(edgeWeights(r, kind).keys()); }
function edgeWeights(r: ArrayRef, kind: GKind): Map<string, number | undefined> {
  const e = new Map<string, number | undefined>();
  (r.elems as ArrayValue[]).forEach((row, u) => row.elems.forEach((v, j) => {
    if (kind === "list" && typeof v === "number") e.set(`${u}>${v}`, undefined);
    if (kind === "matrix" && v === 1) e.set(`${u}>${j}`, undefined);
    if (kind === "wlist") { const we = wEntry(v); if (we) e.set(`${u}>${we.to}`, we.w); }
  }));
  return e;
}
function gcands(state: RuntimeState, claims: Claims): { r: ArrayRef; kind: GKind }[] {
  const out: { r: ArrayRef; kind: GKind }[] = [];
  for (const r of collectArrays(state)) {
    if (claims.arrays.has(r.id) || r.released || r.elems.length < 2 || !r.elems.every(isArr)) continue;
    const rows = r.elems as ArrayValue[], n = rows.length;
    const ints = rows.every((row) => row.elems.every((v) => typeof v === "number"));
    if (!ints) {      // a weighted adjacency list: every entry a (neighbour, weight) pair whose neighbour is a valid vertex index
      const ok = rows.some((row) => row.elems.length > 0) && rows.every((row) => row.elems.every((v) => { const we = wEntry(v); return !!we && we.to >= 0 && we.to < n; }));
      if (ok) out.push({ r, kind: "wlist" });
      continue;
    }
    const square01 = rows.every((row) => row.elems.length === n && row.elems.every((v) => v === 0 || v === 1));
    const validIds = rows.every((row) => row.elems.every((v) => (v as number) >= 0 && (v as number) < n));
    const listy = /list|neigh/i.test(textOf(r));          // `adj`/`graph` fit both designs: a square 0/1 table is a matrix unless the name says list
    if (square01 && !listy) out.push({ r, kind: "matrix" });
    else if (validIds && rows.some((row) => row.elems.length > 0)) out.push({ r, kind: "list" });
  }
  return out;
}

/** An adjacency map: std::map / unordered_map from a vertex (scalar or string) to a vector of vertices of the same kind. Drawn as a graph in
 *  addition to the map's own scene. It counts as a graph when its name says so (g, graph, adj, edges, neigh...) or every neighbour is itself a key
 *  (so a map of grades is not a graph). Vertices: the keys, then neighbours that are not keys, in first-seen order. */
function adjacencyMaps(state: Pick<RuntimeState, "frames" | "objects">): { id: string; label: string; verts: Value[]; edges: [number, number][] }[] {
  const out: { id: string; label: string; verts: Value[]; edges: [number, number][] }[] = [];
  const vertexLike = (x: Value) => typeof x === "number" || typeof x === "string";
  for (const r of collectStl(state)) {
    const v = r.v;
    if (!(v.container === "map" || v.container === "unordered_map") || !v.entries.length) continue;
    const ok = v.entries.every((e) => e.key !== undefined && vertexLike(e.key) && isArr(e.value) && e.value.elems.every((x) => vertexLike(x) && typeof x === typeof e.key));
    if (!ok || !v.entries.some((e) => (e.value as ArrayValue).elems.length > 0)) continue;
    const keys = new Set(v.entries.map((e) => compact(e.key)));
    const closed = v.entries.every((e) => (e.value as ArrayValue).elems.every((x) => keys.has(compact(x))));
    const named = /^(g|G)$|graph|adj|edge|neigh|link/i.test(r.label.split(".").pop() ?? "");
    if (!closed && !named) continue;
    const idx = new Map<string, number>(), verts: Value[] = [];
    const vid = (x: Value) => { const k = compact(x); if (!idx.has(k)) { idx.set(k, verts.length); verts.push(x); } return idx.get(k)!; };
    for (const e of v.entries) vid(e.key!);
    const edges: [number, number][] = [];
    for (const e of v.entries) for (const x of (e.value as ArrayValue).elems) edges.push([vid(e.key!), vid(x)]);
    out.push({ id: `mapgraph:${r.id}`, label: r.label, verts, edges });
  }
  return out;
}

export const graphMapAdapter: DataStructureAdapter = {
  id: "graph-map",
  canHandle: (state) => adjacencyMaps(state).length > 0,
  interpret(state) {
    const prev = state.prev ? new Map(adjacencyMaps(state.prev).map((g) => [g.id, new Set(g.edges.map(([a, b]) => `${compact(g.verts[a])}>${compact(g.verts[b])}`))])) : null;
    return adjacencyMaps(state).map((g) => {
      const key = (i: number) => compact(g.verts[i]);
      const es = new Set(g.edges.map(([a, b]) => `${key(a)}>${key(b)}`));
      const sym = [...es].every((e) => { const [a, b] = e.split(">"); return es.has(`${b}>${a}`); });
      const s = newScene(g.id, "graph", `Graph (adjacency map) ${g.label}`, 0.85, `map from a vertex to a vector of vertices`);
      layoutCircle(g.verts.length).forEach((p, i) => s.nodes.push({ id: `${s.id}.v:${key(i)}`, label: key(i), x: p.x - 20, y: p.y - 20, w: 40, h: 40, shape: "circle", status: "live", index: i }));
      const seen = new Set<string>(), before = prev?.get(g.id);
      for (const [a, b] of g.edges) {
        const e = `${key(a)}>${key(b)}`;
        if (seen.has(e) || (sym && seen.has(`${key(b)}>${key(a)}`))) continue;
        seen.add(e);
        s.edges.push({ id: `${s.id}.${e}`, from: `${s.id}.v:${key(a)}`, to: `${s.id}.v:${key(b)}`, kind: "edge", directed: !sym, changed: !!before && !before.has(e) });
      }
      s.notes.push(sym ? "All edges are symmetric: drawn as undirected." : "Edges are directed (key → each vertex in its vector).");
      fit(s); return s;
    });
  },
};

/** Union-find (disjoint sets): an int array named like a parent array (`parent`, `par`, `fa`, `root`, `leader`, or any int array of a struct named
 *  like a DSU) whose values are valid indices and form a forest (following parents from any i reaches a root r with parent[r] == r, no cycle).
 *  Drawn as an extra scene after the array's own (it does not claim the array): edges i -> parent[i], roots on top. */
const PARENT = /^(parent|parents|par|pa|fa|father|root|roots|leader|link|up|uf|dsu)$/i, DSU_T = /dsu|union|disjoint|\buf\b|unionfind/i;
function forestOf(r: ArrayRef): number[] | null {
  const name = r.label.split(" → ")[0]!.split(/\.|->/).pop()!.replace(/@\w+$/, "");
  if (r.kind !== "array" && r.kind !== "vector") return null;
  if (!PARENT.test(name) && !(r.owner && DSU_T.test(r.owner) && /par|fa|root|lead|link|up/i.test(name))) return null;
  const p = r.elems, n = p.length;
  if (n < 2 || !p.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < n)) return null;
  const par = p as number[];
  for (let i = 0; i < n; i++) { let x = i, k = 0; while (par[x] !== x) { x = par[x]!; if (++k > n) return null; } }
  return par;
}
export const unionFindAdapter: DataStructureAdapter = {
  id: "union-find",
  canHandle: (state) => collectArrays(state).some((r) => !r.released && forestOf(r)),
  interpret(state) {
    const out: Scene[] = [];
    for (const r of collectArrays(state)) {
      const par = r.released ? null : forestOf(r);
      if (!par) continue;
      const pr = prevOf(state, r.id), prevPar = pr && !pr.released ? forestOf(pr) : null;
      const n = par.length, kids: number[][] = par.map(() => []), roots: number[] = [];
      par.forEach((p, i) => (p === i ? roots.push(i) : kids[p]!.push(i)));
      const label = r.label.split(" → ")[0]!;
      const s = newScene(`${r.id}:forest`, "graph", `Union-find forest ${label} — ${roots.length} sets`, 0.8,
        `'${label}' holds valid indices that form a forest (each element reaches a root r with ${label}[r] == r)`);
      const { pos } = layoutTree(roots.map(String), (id) => kids[Number(id)]!.map(String), 56, 76);
      for (let i = 0; i < n; i++) {
        const q = pos.get(String(i))!;
        s.nodes.push({ id: `${s.id}.v${i}`, label: String(i), x: q.x, y: q.y, w: 40, h: 40, shape: "circle", index: i,
          status: prevPar && prevPar[i] !== par[i] ? "changed" : "live", doubleBorder: par[i] === i });
        if (par[i] !== i) s.edges.push({ id: `${s.id}.${i}>${par[i]}`, from: `${s.id}.v${i}`, to: `${s.id}.v${par[i]}`, kind: "edge", directed: true, changed: !!prevPar && prevPar[i] !== par[i] });
      }
      s.notes.push(`Each element points at ${label}[i]; roots (double border) are the set representatives.`);
      fit(s); out.push(s);
    }
    return out;
  },
};
