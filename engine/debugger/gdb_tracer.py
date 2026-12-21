"""GDB backend: single-steps a -O0 -g debuggee and writes trace schema v5 (JSONL).
Run:  gdb -q -batch -x gdb_tracer.py --args ./prog    with DSV_* env vars (see CONFIG).
Principle: every value written here was read from the debuggee's memory; nothing is inferred or invented."""
import bisect, gdb, glob, itertools, json, math, os, re, shlex, signal, sys, threading, time

SCHEMA = 6
E = os.environ
MAX_STEPS = int(E.get("DSV_MAX_STEPS", "20000"))
STALL_SECONDS = float(E.get("DSV_STALL_SECONDS", "3"))      # max wall time inside ONE gdb `step`
MAX_OBJECTS = int(E.get("DSV_MAX_OBJECTS", "3000"))
MAX_DEPTH = int(E.get("DSV_MAX_DEPTH", "300"))       # user frames; deeper ends the trace as depth_limit (runaway recursion). 0 = no limit
MAX_ELEMS = 512
# Heap objects are read by an iterative worklist (M13), so a list/tree chain no longer costs Python stack; the limit only bounds the nesting inside one
# value (structs in structs, STL entries). DSV_TEST_RECURSION_LIMIT: test hook (a low limit proves chains do not recurse).
sys.setrecursionlimit(int(E.get("DSV_TEST_RECURSION_LIMIT") or 5000))
MAX_STL = int(E.get("DSV_MAX_STL_ELEMS", "200"))   # entries read per STL container per step (the rest is only counted)
NO_PRINTERS = E.get("DSV_NO_PRINTERS") == "1"      # test hook: behave as if no libstdc++ pretty-printers exist
# M9 sub-line stepping: budgets (a line that exceeds either falls back to the per-line read), kill switch
SUBSTEP = E.get("DSV_SUBSTEP", "1") != "0"
SUB_LINE = int(E.get("DSV_SUBSTEP_LINE", "64"))     # max sub-stops per execution of one line
SUB_RUN = int(E.get("DSV_SUBSTEP_RUN", "5000"))     # max sub-stops (snapshots) per run
SRC = os.path.realpath(E["DSV_SRC"])
DRIVER = os.path.realpath(E["DSV_DRIVER"]) if E.get("DSV_DRIVER") else None
# User code = the visualized file, the driver, and any other source file under the visualized file's folder (other .c/.cpp files, the student's own headers).
USER_DIR = os.path.realpath(E.get("DSV_USER_DIR") or os.path.dirname(SRC))
OUT = open(E["DSV_OUT"], "w")
LOG = E["DSV_ALLOC_LOG"]
open(LOG, "w").close()

allocs = {}        # base -> {"size", "state"}
children = {}      # base of a make_shared control block -> synthetic allocations of the T objects living inside it (see register_inplace)
known = {}         # base -> gdb.Type of element/struct (learned the first time a typed pointer reaches it)
double_frees = []
logpos = 0
hx = hex
def fnum(x):
    """JSON has no NaN/Infinity literals (json.dumps would write invalid JSON): non-finite floats go as "nan" / "inf" / "-inf"."""
    return x if math.isfinite(x) else ("nan" if x != x else ("inf" if x > 0 else "-inf"))

def tname(ty):
    """One spelling per type. A struct/union/enum with a tag is named by its tag however it was reached ("struct Node", "Node", or a
    typedef of it); an anonymous one (`typedef struct {...} Name;`) is named by the typedef, which only the UNSTRIPPED type still has."""
    try:
        st = ty.strip_typedefs().unqualified()
        if st.code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION, gdb.TYPE_CODE_ENUM) and st.name: return st.name
    except gdb.error: pass
    return re.sub(r"\b(struct|union|enum)\s+(?=\w)", "", str(ty))

def read_log():
    """Apply the shim's new log lines to `allocs`. Every block whose status or size changes is recorded in `_changed` (cached objects pointing into it are re-read)."""
    global logpos
    with open(LOG) as f:
        f.seek(logpos); data = f.read(); logpos = f.tell()
    for ln in data.splitlines():
        p = ln.split()
        if len(p) < 2: continue
        a = int(p[1], 16)
        if p[0] == "A":
            if children.get(a) or allocs.get(a, {}).get("state") == "LIVE": _alog["plain"] = False
            drop_children(a); alloc_put(a, int(p[2])); known.pop(a, None); _changed.append((a, a + max(int(p[2]), 1))); _alog["touched"].add(a)
        elif p[0] == "R":     # realloc: R old new size. The learned type follows the block, whether it grew in place or moved.
            _alog["plain"] = False
            new = int(p[2], 16); ty = known.get(a) if a else None
            if a in allocs: _changed.append((a, a + max(allocs[a]["size"], 1)))
            _changed.append((new, new + max(int(p[3]), 1)))
            if a and a != new and a in allocs: allocs[a]["state"] = "FREED"      # moved: the old block is freed (keeps its type, like free())
            alloc_put(new, int(p[3]))
            if a != new: known.pop(new, None)
            if ty is not None: known[new] = ty
        elif p[0] == "F":
            if a not in allocs or allocs[a]["state"] != "LIVE" or children.get(a): _alog["plain"] = False
            _alog["touched"].add(a)
            if a in allocs and allocs[a]["state"] == "FREED": double_frees.append(hx(a))
            if a in allocs: allocs[a]["state"] = "FREED"; _changed.append((a, a + max(allocs[a]["size"], 1)))
            for c in children.get(a, ()):
                if c in allocs: allocs[c]["state"] = "FREED"

def drop_children(b):
    for c in children.pop(b, ()):
        i = alloc_pop(c); known.pop(c, None)
        if i: _changed.append((c, c + max(i["size"], 1)))

_starts = []         # sorted bases of `allocs` (find_alloc's index)
_ord = {}            # base -> rank of its insertion into `allocs` (= its dict order: re-assigning a key keeps its place, popping it loses it)
_rank = [0]; _maxsz = [1]   # next rank; the largest block size ever seen (a block containing addr starts after addr - _maxsz)

def alloc_put(b, size):
    """allocs[b] = a LIVE block of `size`, keeping find_alloc's index."""
    if b not in allocs: bisect.insort(_starts, b); _ord[b] = _rank[0]; _rank[0] += 1
    allocs[b] = {"size": size, "state": "LIVE"}
    if size > _maxsz[0]: _maxsz[0] = size

def alloc_pop(b):
    i = allocs.pop(b, None)
    if i is not None: del _starts[bisect.bisect_left(_starts, b)]; del _ord[b]
    return i

def find_alloc(addr):
    """Innermost live allocation containing addr (a make_shared object nests inside its control block); else a freed one (live wins over stale: freed blocks may overlap reused memory).
    Smallest size wins; among equal sizes the block inserted first (the order a scan of `allocs` would meet them)."""
    i0 = allocs.get(addr)                       # fast path: a LIVE block that starts exactly at addr is the innermost one containing it (a make_shared child starts strictly inside its parent)
    if i0 is not None and i0["state"] == "LIVE": return addr, i0
    best = stale = (None, None); bk = sk = None
    for k in range(bisect.bisect_right(_starts, addr - _maxsz[0]), bisect.bisect_right(_starts, addr)):
        b = _starts[k]; i = allocs[b]
        if addr < b + max(i["size"], 1):
            key = (i["size"], _ord[b])
            if i["state"] == "LIVE":
                if bk is None or key < bk: best, bk = (b, i), key
            elif sk is None or key < sk: stale, sk = (b, i), key
    return best if best[0] is not None else stale

SP_RE = re.compile(r"^std::(?:__cxx11::)?(?:shared_ptr|weak_ptr|__shared_ptr|__weak_ptr)<")
def register_inplace(v):
    """`std::make_shared<T>` allocates ONE block (the control block with T inside). The shim sees that block, not T. When a shared/weak_ptr's `_M_ptr` points strictly inside its own
    control block (`_M_refcount._M_pi`), T gets a synthetic allocation of its own, so pointers to it are ordinary exact pointers and it is drawn like any heap object.
    Its state follows the block (freed when the block is freed; note T's destructor may have run while weak_ptrs keep the block alive: contents are then stale)."""
    try:
        p = int(v["_M_ptr"]); pi = int(v["_M_refcount"]["_M_pi"])
        if not p or not pi or p == pi or p in allocs: return
        info = allocs.get(pi)
        if info is None or info["state"] != "LIVE": return
        size = v["_M_ptr"].type.strip_typedefs().target().strip_typedefs().sizeof
        if size <= 0 or not (pi < p and p + size <= pi + info["size"]): return
        alloc_put(p, size); children.setdefault(pi, []).append(p); cache_clear(); _spans["full"] = True; _dirty_now[0] = True; _aver[0] += 1      # rare (make_shared): start over
    except Exception: pass

def classify(addr):
    if addr == 0: return "null", None, 0
    b, i = find_alloc(addr)
    if b is None: return "unresolved", None, 0
    return ("object" if i["state"] == "LIVE" else "freed"), b, addr - b

def is_vector(t):
    n = t.name or str(t)
    return n.startswith("std::vector<") and not n.startswith("std::vector<bool")

def read_vector_bool(v):
    """`std::vector<bool>` packs its elements as bits into words (`_M_start`/`_M_finish` = word pointer + bit offset). Read as a vector of bools;
    its struct is not walked, so the packed words never appear as an array of numbers."""
    r = {"kind": "vector", "elemType": "bool", "capacity": 0, "elems": []}
    a = addr_of(v)
    if a: r["addr"] = a
    try:
        imp = v["_M_impl"]; st, fi = imp["_M_start"], imp["_M_finish"]
        sp, so, fp, fo = int(st["_M_p"]), int(st["_M_offset"]), int(fi["_M_p"]), int(fi["_M_offset"])
        wb = st["_M_p"].type.strip_typedefs().target().sizeof; bits = 8 * wb
        if not sp: return r
        n = (fp - sp) // wb * bits + fo - so
        if n < 0 or n > (1 << 24) or classify(sp)[0] != "object": r["released"] = True; return r     # unconstructed or destroyed
        r["capacity"] = (int(imp["_M_end_of_storage"]) - sp) // wb * bits
        cnt = min(n, MAX_ELEMS)
        mem = bytes(gdb.selected_inferior().read_memory(sp, (so + cnt + bits - 1) // bits * wb)) if cnt else b""
        word = lambda k: int.from_bytes(mem[k * wb:(k + 1) * wb], sys.byteorder)
        r["elems"] = [bool((word((so + i) // bits) >> ((so + i) % bits)) & 1) for i in range(cnt)]
    except (gdb.error, gdb.MemoryError, ValueError): r["released"] = True
    return r

def addr_of(v):
    try: return hx(int(v.address))
    except Exception: return None

# --- M13: incremental snapshots + iterative structure walk ---------------------------------------------------------------------------------
# Heap objects are read from a LIFO worklist, never by recursion: a pointer to an object is *discovered* while a value is read and read afterwards,
# in the same depth-first pre-order the old recursive walk used (so object order and events are unchanged). Chain length is then bounded by
# MAX_OBJECTS, not by Python's stack. A parsed object is cached with its raw bytes: while its bytes are unchanged and nothing it points into changed
# allocation status, it is reused instead of re-parsed field by field. Objects whose rendering reads other memory (strings behind char*, STL
# containers, std::string, smart pointers, references) are never cached.
_stack = []          # pending (base, type, gated): read when popped; `gated` = subject to MAX_OBJECTS (pointer-discovered)
_coll = [None]       # list receiving the objects discovered while one value / one object is read (None: discovery off)
_objs = [None]       # the snapshot's object table: discovery only for it (cross-checks read into throwaway dicts)
_ext = [False]       # the object being parsed depends on memory outside itself
_ptrs = [None]       # raw pointer values classified while parsing one object
_cache = {}          # base -> (type name, bytes, entry, discovered children, pointer values, type object, key (hex base), children reversed (stack order))
_changed = []        # (start, end) of blocks whose allocation status changed since the last snapshot
_cidx = {}           # granule (address >> GRAN) -> cached bases whose own address or one of whose pointer values lies in it (invalidate's index)
GRAN = 6
_alog = {"touched": set(), "plain": True}   # since the last snapshot: blocks whose allocation status changed; False when anything but plain new/free lines did it
_mem = {}            # base -> bytes of each LIVE allocation (<= 1 MiB), read in a few contiguous spans per snapshot
CACHE_MAX_BYTES = 1 << 20
_roots = []          # this snapshot's top-level values' discovered objects, in reading order (one list per value)
_dirty_now = [False] # the allocation table changed while values were read (make_shared registration)
_dirty_obj = [False] # an object of this snapshot was not cacheable (depends on other memory / not in _mem)
_prev = {"sig": None, "objs": None, "clean": False, "prefix": [], "vis": None, "multi": False, "relinked": False}   # of the last full walk; prefix[i] = table size after root i
_multi = [False]     # during a walk: some object was reached by pointers of two different types (the first one decides how it is read)
_spans = {"layout": None, "index": {}, "full": False, "fresh": set()}   # span layout (updated when allocations change; see build_spans), base -> its span, rebuild at the next change
_aver = [0]          # allocation-table version: bumped whenever `allocs` changes (shim log lines applied, make_shared registration)
_lists = {"ver": -1, "live": [], "freed": []}  # per version: LIVE and FREED blocks in `allocs` order, as (base, key)
_ghosts = {}         # base -> (type object, entry) of a FREED block's table entry, reused while its type is the same
_stats = {"reused": 0, "patched": 0, "allocPatched": 0, "walked": 0}    # how each stop's object table was made (end record `snapshots`, diagnostics/tests)
CHUNK, BIG_CHUNK = 256, 4096   # a changed span is compared in BIG_CHUNK, then CHUNK pieces to find the blocks whose bytes changed
CACHE = E.get("DSV_NO_CACHE") != "1"     # DSV_NO_CACHE=1: test hook, re-parse every object at every stop (the reference the cache must equal)

# A span is [start, end, blocks [(base, size)] sorted by base, starts, running max of block ends, nested?, last bytes read, start of those bytes].
SP_ST, SP_EN, SP_BL, SP_STARTS, SP_PMAX, SP_NESTED, SP_BYTES, SP_BST = range(8)

def build_spans():
    """The span layout from scratch: LIVE blocks (0 < size <= 1 MiB) grouped greedily into contiguous spans of at most 1 MiB (gaps < 512 bytes)."""
    live = sorted((b, i["size"]) for b, i in allocs.items() if i["state"] == "LIVE" and 0 < i["size"] <= CACHE_MAX_BYTES)
    spans = []
    for b, sz in live:
        if spans and b <= spans[-1][SP_EN] + 512 and b + sz - spans[-1][SP_ST] <= CACHE_MAX_BYTES: spans[-1][SP_EN] = max(spans[-1][SP_EN], b + sz); spans[-1][SP_BL].append((b, sz))
        else: spans.append([b, b + sz, [(b, sz)]])
    idx = {}
    for sp in spans:          # block starts and the running maximum of block ends (blocks can nest: a make_shared object inside its control block)
        starts, pmax, m, nested = [], [], 0, False
        for b, sz in sp[SP_BL]:
            if b < m: nested = True
            starts.append(b); m = max(m, b + sz); pmax.append(m); idx[b] = sp
        sp.extend((starts, pmax, nested, None, None))
    _spans.update(layout=spans, index=idx, full=False)

def relayout(touched):
    """Update the span layout for blocks whose allocation status changed by plain new/free lines: a freed block leaves its span (the span's range
    stays; an emptied span is dropped), a new one joins the span it lies in or next to (or starts its own). Only spans without nested blocks are
    changed, and a new block must not overlap a neighbour; else False (the caller rebuilds the layout). The spans whose range changed are compared
    with their last bytes over the common range (load_mem)."""
    spans, idx, fresh = _spans["layout"], _spans["index"], _spans["fresh"]
    for b in sorted(touched):
        sp = idx.get(b)
        if sp is not None:                               # it was in the layout: take it out (re-added below if it is LIVE again)
            if sp[SP_NESTED]: return False
            j = bisect.bisect_left(sp[SP_STARTS], b)
            if j >= len(sp[SP_STARTS]) or sp[SP_STARTS][j] != b: return False
            del sp[SP_BL][j], sp[SP_STARTS][j], sp[SP_PMAX][j]
            del idx[b]; _mem.pop(b, None)
            if not sp[SP_BL]: del spans[next(n for n, x in enumerate(spans) if x is sp)]
        i = allocs.get(b)
        if i is None or i["state"] != "LIVE" or not 0 < i["size"] <= CACHE_MAX_BYTES: continue
        sz = i["size"]
        k = bisect.bisect_right([x[SP_ST] for x in spans], b) - 1
        sp = None
        for c in ((spans[k],) if k >= 0 else ()) + ((spans[k + 1],) if k + 1 < len(spans) else ()):
            if c[SP_NESTED] or b > c[SP_EN] + 512 or b + sz < c[SP_ST] - 512: continue
            if max(c[SP_EN], b + sz) - min(c[SP_ST], b) > CACHE_MAX_BYTES: continue
            sp = c; break
        if sp is None:
            sp = [b, b + sz, [], [], [], False, None, None]; spans.insert(k + 1, sp)
        j = bisect.bisect_left(sp[SP_STARTS], b)
        if (j > 0 and sp[SP_PMAX][j - 1] > b) or (j < len(sp[SP_STARTS]) and sp[SP_STARTS][j] < b + sz): return False      # overlaps a neighbour
        sp[SP_BL].insert(j, (b, sz)); sp[SP_STARTS].insert(j, b); sp[SP_PMAX].insert(j, b + sz)      # no nesting: the running max of ends is the end
        sp[SP_ST] = min(sp[SP_ST], b); sp[SP_EN] = max(sp[SP_EN], b + sz); idx[b] = sp; fresh.add(b)
    return True

def load_mem(layout_changed, touched=None):
    """Read the LIVE blocks (<= 1 MiB) in a few contiguous spans. The span layout changes only when allocations changed: incrementally for plain
    new/free lines (`touched`, relayout), else rebuilt. Returns (same, dirty): `same` when no span's bytes changed (and the layout is the same);
    `dirty` = every block whose bytes may have changed (a superset: all blocks overlapping a differing CHUNK, and every block new in the layout),
    re-sliced into _mem; the other blocks' _mem bytes are unchanged and still current. After a rebuild every block is re-sliced and `dirty` = the
    blocks whose bytes differ from before (new blocks included)."""
    old_mem = None; _spans["fresh"] = set()
    if _spans["layout"] is None or (layout_changed and (touched is None or _spans["full"] or not relayout(touched))):
        old_mem = dict(_mem); _mem.clear(); build_spans(); _spans["fresh"] = set()      # a failed relayout's partial work is discarded
    same = not layout_changed; dirty = set()
    inf = gdb.selected_inferior()
    for sp in _spans["layout"]:
        st, en, blocks, starts, pmax = sp[SP_ST], sp[SP_EN], sp[SP_BL], sp[SP_STARTS], sp[SP_PMAX]
        try: m = bytes(inf.read_memory(st, en - st))
        except Exception: m = None                    # not cached this stop
        old, ost = sp[SP_BYTES], sp[SP_BST]
        if m is not None and ost == st and m == old: continue
        same = False; sp[SP_BYTES], sp[SP_BST] = m, st
        if m is None:
            for b, sz in blocks: dirty.add(b); _mem.pop(b, None)
            continue
        if old is None: ranges = [(st, en)]
        else:                                         # compare over the common range; what the span gained is changed
            a, z = max(st, ost), min(en, ost + len(old))
            ranges = [(a + lo, a + hi) for lo, hi in diff_ranges(old[a - ost:z - ost], m[a - st:z - st])] if a < z else []
            if st < a: ranges.append((st, a))
            if z < en: ranges.append((max(z, st), en))
        for lo, hi in ranges:
            j = bisect.bisect_right(starts, hi - 1) - 1
            while j >= 0 and pmax[j] > lo:            # every block overlapping [lo, hi): none at or before j once the running max end is <= lo
                b, sz = blocks[j]
                if b + sz > lo: _mem[b] = m[b - st:b - st + sz]; dirty.add(b)
                j -= 1
    idx = _spans["index"]
    for b in _spans["fresh"]:                         # a block new in the layout is sliced even where the span's bytes did not change (a reused address)
        sp = idx.get(b)
        if sp is None: continue
        m = sp[SP_BYTES]; dirty.add(b)
        if m is None: _mem.pop(b, None)
        else: _mem[b] = m[b - sp[SP_BST]:b - sp[SP_BST] + allocs[b]["size"]]
    if old_mem is not None: dirty = {b for b in dirty if old_mem.get(b) != _mem.get(b)}     # a rebuilt layout re-slices every block: keep those whose bytes changed
    return same, dirty

def diff_ranges(a, b):
    """Offsets [lo, hi) covering every byte where the equal-length byte strings a and b differ, CHUNK-aligned (coarse BIG_CHUNK pass first)."""
    out, n = [], len(a)
    for i in range(0, n, BIG_CHUNK):
        if a[i:i + BIG_CHUNK] == b[i:i + BIG_CHUNK]: continue
        for j in range(i, min(i + BIG_CHUNK, n), CHUNK):
            if a[j:j + CHUNK] != b[j:j + CHUNK]:
                hi = min(j + CHUNK, n)
                if out and out[-1][1] == j: out[-1][1] = hi
                else: out.append([j, hi])
    return out

def invalidate():
    """Drop cached objects that lie in, or point into, a block whose allocation status changed (a pointer's kind object/freed/unresolved may differ now).
    Candidates come from the granule index (_cidx); a range wider than the index is checked against every cached object. Returns the dropped bases."""
    if not _changed: return []
    rs = list(_changed); del _changed[:]
    cand = set()
    for lo, hi in rs:
        g0, g1 = lo >> GRAN, (hi - 1) >> GRAN
        if g1 - g0 >= len(_cidx): cand = None; break
        for g in range(g0, g1 + 1):
            s = _cidx.get(g)
            if s: cand |= s
    pool = list(_cache) if cand is None else cand
    out = sorted(b for b in pool if b in _cache and any(lo <= b < hi or any(lo <= q < hi for q in _cache[b][4]) for lo, hi in rs))
    for b in out: cache_del(b)
    return out

def cache_put(b, c):
    old = _cache.get(b)
    if old is not None: _unindex(b, old)
    _cache[b] = c
    for q in (b, *c[4]): _cidx.setdefault(q >> GRAN, set()).add(b)

def _unindex(b, c):
    for q in (b, *c[4]):
        s = _cidx.get(q >> GRAN)
        if s is not None:
            s.discard(b)
            if not s: del _cidx[q >> GRAN]

def cache_del(b):
    c = _cache.pop(b, None)
    if c is not None: _unindex(b, c)

def cache_clear(): _cache.clear(); _cidx.clear()

def discover(base, ty, objs):
    if _coll[0] is not None and objs is _objs[0]: _coll[0].append((base, ty, True))

def drain(objs):
    """Read the pending objects. A cache hit (bytes and type unchanged) is handled inline: it is most of the objects at most stops."""
    st, cache, mem, kn, use = _stack, _cache, _mem, known, CACHE
    while st:
        base, ty, gated = st.pop()
        c = cache.get(base)
        key = c[6] if c is not None else hx(base)
        if key in objs:
            if c is not None and c[5] is not ty and c[0] != tname(ty): _multi[0] = True
            continue
        if gated and len(objs) >= MAX_OBJECTS: continue
        if use and c is not None:
            raw = mem.get(base)
            if raw is not None and (raw is c[1] or raw == c[1]) and (c[5] is ty or c[0] == tname(ty)):
                objs[key] = c[2]; kn[base] = ty; st.extend(c[7]); continue
        read_heap(base, ty, objs)

def read_top(v, objs):
    """Read one top-level value (a local or a global); the heap objects it points at are collected in _roots and read by snapshot(), in the same
    order as if each value's objects were read right after it (reading a value never depends on the objects read so far)."""
    saved, kids = _coll[0], []
    _coll[0] = kids
    try: r = read_val(v, objs)
    finally: _coll[0] = saved
    _roots.append(kids)
    return r

def read_struct_fields(v, t, objs, depth):
    fields = {}
    for f in t.fields():
        if f.is_base_class:
            fields.update(read_struct_fields(v[f], f.type.strip_typedefs(), objs, depth)); continue
        if not f.name:                               # anonymous struct/union member: its members belong to the enclosing aggregate
            ft = f.type.strip_typedefs()
            if ft.code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION) and getattr(f, "bitpos", None) is not None:
                fields.update(read_struct_fields(v[f], ft, objs, depth))
            continue
        if f.name and not hasattr(f, "enumval"):
            if f.bitpos is None: continue            # static member
            fields[f.name] = read_val(v[f.name], objs, depth + 1)
    return fields

_chars = {}
def char_fields(tt):
    """Names of the char-typed scalar members of a struct type (base classes and anonymous members flattened, like read_struct_fields), cached
    per type: their values are numbers in the trace, and the viewer shows them as characters. int8_t/uint8_t are small numbers, not characters."""
    key = str(tt)
    if key in _chars: return _chars[key]
    out = []
    try:
        for f in tt.fields():
            ft = f.type.strip_typedefs()
            if f.is_base_class or (not f.name and ft.code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION)): out += char_fields(ft); continue
            if not f.name or getattr(f, "bitpos", None) is None: continue
            if ft.code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR) and ft.sizeof == 1 and "char" in str(ft) and "int8" not in str(f.type): out.append(f.name)
    except Exception: pass
    _chars[key] = out
    return out

def read_heap(base, ty, objs):
    """Read the heap allocation at base as struct (typed pointer) or array (scalar/pointer element type). Reuses the cached entry when its bytes are unchanged.
    Pointers to other objects are discovered (read later by `drain`), never followed here."""
    key = hx(base)
    if key in objs: return
    info = allocs[base]; known[base] = ty
    raw, c = _mem.get(base), _cache.get(base)
    if CACHE and c is not None and raw is not None and c[1] == raw and (c[5] is ty or c[0] == tname(ty)):    # children replayed from the cache carry the same type object
        objs[key] = c[2]; _stack.extend(c[7]); return
    tn, tt = tname(ty), ty.strip_typedefs()
    ent = {"type": tn, "state": "LIVE", "size": info["size"]}
    objs[key] = ent
    saved, kids = (_coll[0], _ext[0], _ptrs[0]), []
    _coll[0], _ext[0], _ptrs[0] = kids, False, []
    try:
        p = gdb.Value(base).cast(ty.pointer())
        if tt.code == gdb.TYPE_CODE_STRUCT or tt.code == gdb.TYPE_CODE_UNION:
            if info["size"] >= tt.sizeof and tt.sizeof > 0 and info["size"] // tt.sizeof > 1:   # new T[n] of structs
                n = min(info["size"] // tt.sizeof, MAX_ELEMS)
                ent["type"] = tn + "[]"; ent["elems"] = [read_val((p + i).dereference(), objs, 1) for i in range(n)]
            else:
                ent["fields"] = read_struct_fields(p.dereference(), tt, objs, 0)
                cf = char_fields(tt)
                if cf: ent["chars"] = cf
        else:
            sz = max(tt.sizeof, 1); n = min(info["size"] // sz, MAX_ELEMS)
            ent["type"] = tn + "[]"; ent["elems"] = [read_val((p + i).dereference(), objs, 1) for i in range(n)]
    except gdb.error as e:
        ent["state"] = "UNREADABLE"; ent["error"] = str(e); _ext[0] = True
    finally:
        ext, ptrs = _ext[0], _ptrs[0]
        _coll[0], _ext[0], _ptrs[0] = saved
    if raw is not None and not ext: cache_put(base, (tn, raw, ent, kids, ptrs, ty, key, tuple(reversed(kids))))
    else: cache_del(base); _dirty_obj[0] = True
    _stack.extend(reversed(kids))

# --- STL containers (M8): map/set/list read by a validated node walk, everything else via libstdc++'s GDB pretty-printers --------
STL_RE = re.compile(r"^std::(?:__cxx11::)?(map|multimap|set|multiset|unordered_map|unordered_multimap|unordered_set|unordered_multiset|list|deque)<")
MAPLIKE = ("map", "multimap", "unordered_map", "unordered_multimap")
# Iterator locals (`auto it = m.begin()`) hold pointers to libstdc++'s own node types; those blocks belong to the container (read by its
# reader) and must not turn into stray "pointer graph" objects of their own.
INTERNAL_NODE_RE = re.compile(r"^std::(_Rb_tree_node|_List_node|__detail::_List_node|__detail::_Hash_node|_Deque_|_Sp_counted)")
# Their iterators (`it`, a range-for's hidden `__begin`) point into node/chunk storage owned by the container: shown as text, not walked.
ITER_RE = re.compile(r"^std::(_Rb_tree_(const_)?iterator|_List_(const_)?iterator|_Deque_iterator|__detail::_Node_(const_)?iterator)<|^__gnu_cxx::__normal_iterator<")
class Unavailable(Exception): pass
class NotTracked(Unavailable): pass     # a node is not a live allocation of the shim: container unconstructed, destroyed or garbage

def stl_kind(t):
    m = STL_RE.match(t.name or ""); return m.group(1) if m else None

printers_tried = [False]
def register_printers():
    """Tier 1: gdb did not auto-load libstdc++'s printers; load them from the gcc python dir if it exists."""
    for d in sorted(glob.glob("/usr/share/gcc*/python")):
        if not os.path.isdir(os.path.join(d, "libstdcxx")): continue
        sys.path.insert(0, d)
        try:
            from libstdcxx.v6 import register_libstdcxx_printers
            register_libstdcxx_printers(None); return True
        except Exception: sys.path.remove(d)
    return False

def visualizer(v):
    if NO_PRINTERS: return None
    vis = gdb.default_visualizer(v)
    if vis is None and not printers_tried[0]:
        printers_tried[0] = True
        if register_printers(): vis = gdb.default_visualizer(v)
    return vis

_lay = {}
def base_layout(tname, fields):
    """{field: (offset, size)} of a libstdc++ node base, taken from DWARF (not hard-coded)."""
    if tname not in _lay:
        try: t = gdb.lookup_type(tname)
        except gdb.error: raise Unavailable("type %s not in debug info" % tname)
        o = {f.name: (f.bitpos // 8, f.type.sizeof) for f in t.fields() if f.name and getattr(f, "bitpos", None) is not None}
        for f in fields:
            if f not in o: raise Unavailable("%s has no field %s (unsupported libstdc++ layout)" % (tname, f))
        _lay[tname] = (o, t.sizeof)
    return _lay[tname]

def mem(addr, n):
    try: return bytes(gdb.selected_inferior().read_memory(addr, n))
    except gdb.MemoryError: raise NotTracked("node memory at %s is unreadable" % hx(addr))

def live_node(a):
    i = allocs.get(a)
    if i is None or i["state"] != "LIVE": raise NotTracked("node %s is not a live heap allocation" % hx(a))

def storage_offset(tmpl, vt):
    try: nt = gdb.lookup_type("%s<%s>" % (tmpl, vt))
    except gdb.error: raise Unavailable("node type %s<%s> not in debug info" % (tmpl, vt))
    o = {f.name: f.bitpos // 8 for f in nt.fields() if f.name and getattr(f, "bitpos", None) is not None}
    if "_M_storage" not in o: raise Unavailable("node type has no _M_storage (unsupported libstdc++ layout)")
    return o["_M_storage"]

def int_field(b, lay, f): return int.from_bytes(b[lay[f][0]:lay[f][0] + lay[f][1]], sys.byteorder)

def walk_rb(v, size, cap):
    """In-order walk of a std::map/set red-black tree (the successor algorithm of _Rb_tree_increment) from the leftmost node.
    Returns (header, [node addr], links, root) with links[addr] = (color, parent, left, right) as raw addresses.
    With size <= cap the whole tree is walked and every link is cross-checked; above cap only the first `cap` nodes are returned."""
    impl = v["_M_t"]["_M_impl"]; lay, sz = base_layout("std::_Rb_tree_node_base", ["_M_color", "_M_parent", "_M_left", "_M_right"])
    cache = {}; budget = [30 * min(size, cap) + 100]
    def links(a):
        if a not in cache:
            budget[0] -= 1
            if budget[0] < 0: raise Unavailable("tree walk did not terminate")
            b = mem(a, sz); cache[a] = tuple(int_field(b, lay, f) for f in ("_M_color", "_M_parent", "_M_left", "_M_right"))
        return cache[a]
    def succ(n):
        if links(n)[3]:
            n = links(n)[3]
            while links(n)[2]: n = links(n)[2]
            return n
        p = links(n)[1]
        while n == links(p)[3]: n, p = p, links(p)[1]
        return p if links(n)[3] != p else n
    hdr = int(impl["_M_header"].address); full = size <= cap
    root, node = links(hdr)[1], links(hdr)[2]
    order = []
    while node != hdr and len(order) < min(size, cap):
        live_node(node); order.append(node); node = succ(node)
    if full:
        if node != hdr or len(order) != size: raise Unavailable("tree has %d reachable nodes but size() is %d" % (len(order), size))
        idx = {a: i for i, a in enumerate(order)}
        if size and (root not in idx or links(root)[1] != hdr): raise Unavailable("root link inconsistent")
        for a in order:
            c, p, l, r = links(a)
            if c not in (0, 1): raise Unavailable("invalid node colour %d" % c)
            if p != hdr and p not in idx: raise Unavailable("parent link leaves the tree")
            for ch in (l, r):
                if ch and (ch not in idx or links(ch)[1] != a): raise Unavailable("child/parent links disagree")
    return hdr, order, {a: links(a) for a in order}, root

def walk_list(v, size, cap):
    lay, sz = base_layout("std::__detail::_List_node_base", ["_M_next", "_M_prev"])
    hdr = int(v["_M_impl"]["_M_node"].address); order = []; cur = int_field(mem(hdr, sz), lay, "_M_next"); prev = hdr
    while cur != hdr and len(order) < min(size, cap):
        live_node(cur); b = mem(cur, sz)
        if size <= cap and int_field(b, lay, "_M_prev") != prev: raise Unavailable("prev/next links disagree")
        order.append(cur); prev = cur; cur = int_field(b, lay, "_M_next")
    if size <= cap and (cur != hdr or len(order) != size): raise Unavailable("list has %d reachable nodes but size() is %d" % (len(order), size))
    return hdr, order

MAX_BUCKETS = 2048
def walk_hash(v, size, cap):
    """unordered_*: the nodes form ONE singly linked list (`_M_before_begin._M_nxt`, then `_M_nxt` ...); `_M_buckets[j]` points at the node *before* the first node of bucket j
    (`&_M_before_begin` for the first node). Bucket membership therefore follows from observed memory alone (no hash function needed).
    Returns (nodes in chain order, [per bucket: index of its first node in that order, or -1])."""
    h = v["_M_h"]; lay, sz = base_layout("std::__detail::_Hash_node_base", ["_M_nxt"])
    if size > cap: raise Unavailable("%d elements: the internal view needs at most %d" % (size, cap))
    bc = int(h["_M_bucket_count"])
    if bc < 1 or bc > MAX_BUCKETS: raise Unavailable("%d buckets: the internal view needs 1..%d" % (bc, MAX_BUCKETS))
    hdr = int(h["_M_before_begin"].address); nxt = lambda a: int_field(mem(a, sz), lay, "_M_nxt")
    order = []; cur = nxt(hdr)
    while cur and len(order) <= size:
        live_node(cur); order.append(cur); cur = nxt(cur)
    if cur != 0 or len(order) != size: raise Unavailable("node chain has %d reachable nodes but size() is %d" % (len(order), size))
    idx = {a: i for i, a in enumerate(order)}
    raw = mem(int(h["_M_buckets"]), 8 * bc); ptrs = [int.from_bytes(raw[8 * j:8 * j + 8], sys.byteorder) for j in range(bc)]
    buckets = [-1] * bc; seen = set()
    for j, p in enumerate(ptrs):
        if p == 0: continue
        first = 0 if p == hdr else idx[p] + 1 if p in idx else None
        if first is None or first >= size: raise Unavailable("bucket %d does not point into the node chain" % j)
        if first in seen: raise Unavailable("two buckets start at the same node")
        seen.add(first); buckets[j] = first
    if size and 0 not in seen: raise Unavailable("the first node belongs to no bucket")
    return order, buckets

def attach_hash(v, t, maplike, size, r, kids):
    """Adds node ids + the bucket table to an unordered_* value whose entries were read through the printer (same order as the node chain: cross-checked by count and address)."""
    try:
        if size > MAX_STL: raise Unavailable("%d elements: the internal view needs at most %d" % (size, MAX_STL))
        if not str(t.template_argument(4 if maplike else 3)).startswith("std::allocator<"): raise Unavailable("allocator is not std::allocator")
        if len(r["entries"]) != size: raise Unavailable("pretty-printer yielded %d entries for size() %d" % (len(r["entries"]), size))
        order, buckets = walk_hash(v, size, MAX_STL)
        for n, (k, x) in zip(order, kids):
            for c in (k, x):
                try: a = int(c.address)
                except Exception: continue
                if not (n <= a < n + allocs[n]["size"]): raise Unavailable("node walk disagrees with the pretty-printer")
        for e, n in zip(r["entries"], order): e["id"] = hx(n)
        r["internal"] = {"kind": "hash", "buckets": buckets}; r["source"] = "walk"
    except (Unavailable, NotTracked) as e: r["internal"] = None; r["internalError"] = str(e)
    except gdb.error as e: r["internal"] = None; r["internalError"] = "walk failed: %s" % e

def attach_deque(v, t, size, r, kids):
    """std::deque: a map (array) of fixed-size chunks; elements run from start._M_cur in the first chunk to finish._M_cur in the last. Elements never move on push/pop at the ends,
    so the element address is the identity. Validated: count from the iterators == size(), chunks are live allocations of the expected size, printer addresses agree."""
    try:
        if size > MAX_STL: raise Unavailable("%d elements: the internal view needs at most %d" % (size, MAX_STL))
        if not str(t.template_argument(1)).startswith("std::allocator<"): raise Unavailable("allocator is not std::allocator")
        if len(r["entries"]) != size: raise Unavailable("pretty-printer yielded %d entries for size() %d" % (len(r["entries"]), size))
        im = v["_M_impl"]; esz = t.template_argument(0).sizeof
        if esz <= 0: raise Unavailable("element size unknown")
        n = 512 // esz if esz < 512 else 1
        st, fn = im["_M_start"], im["_M_finish"]
        s_cur, s_first, s_last, s_node = (int(st[k]) for k in ("_M_cur", "_M_first", "_M_last", "_M_node"))
        f_cur, f_first, f_last, f_node = (int(fn[k]) for k in ("_M_cur", "_M_first", "_M_last", "_M_node"))
        cnt = (f_node - s_node) // 8 + 1
        if cnt < 1 or cnt > 4096 or (f_node - s_node) % 8: raise Unavailable("chunk map span %d is implausible" % cnt)
        if s_last - s_first != n * esz or f_last - f_first != n * esz: raise Unavailable("chunk size disagrees with the element size")
        total = (f_cur - s_cur) // esz if cnt == 1 else (cnt - 2) * n + (f_cur - f_first) // esz + (s_last - s_cur) // esz
        if total != size: raise Unavailable("iterators describe %d elements but size() is %d" % (total, size))
        raw = mem(s_node, 8 * cnt); chunks = [int.from_bytes(raw[8 * j:8 * j + 8], sys.byteorder) for j in range(cnt)]
        for c in chunks:
            live_node(c)
            if allocs[c]["size"] < n * esz: raise Unavailable("a chunk is smaller than expected")
        if chunks[0] != s_first or chunks[-1] != f_first: raise Unavailable("map entries disagree with the iterators")
        off = (s_cur - s_first) // esz
        ids = [chunks[(off + i) // n] + ((off + i) % n) * esz for i in range(size)]
        for a, (k, x) in zip(ids, kids):
            try: ca = int(x.address)
            except Exception: continue
            if ca != a: raise Unavailable("chunk walk disagrees with the pretty-printer")
        for e, a in zip(r["entries"], ids): e["id"] = hx(a)
        r["internal"] = {"kind": "deque", "chunk": n, "offset": off, "chunks": [hx(c) for c in chunks]}; r["source"] = "walk"
    except (Unavailable, NotTracked) as e: r["internal"] = None; r["internalError"] = str(e)
    except gdb.error as e: r["internal"] = None; r["internalError"] = "walk failed: %s" % e

def printer_size(vis):
    try:
        txt = str(vis.to_string()); m = re.search(r"with (\d+) element", txt)
        return int(m.group(1)) if m else (0 if txt.startswith("empty") else None)
    except Exception: return None

def lazy_children(vis, maplike, cap):
    """First `cap` elements of the printer, consumed lazily (never the whole container); map-like printers yield key, value, key, value, ..."""
    it = iter(vis.children()); out = []
    cv = lambda x: x if isinstance(x, gdb.Value) else gdb.Value(x)
    while len(out) < cap:
        try: k = next(it)
        except StopIteration: break
        if maplike:
            try: out.append((cv(k[1]), cv(next(it)[1])))
            except StopIteration: break
        else: out.append((None, cv(k[1])))
    return out

def entry(kv, objs, depth, maplike):
    k, val = kv
    e = {"value": read_val(val, objs, depth + 1)}
    if maplike: e["key"] = read_val(k, objs, depth + 1)
    return e

def read_stl(v, t, kind, objs, depth):
    maplike = kind in MAPLIKE
    r = {"kind": "stl", "container": kind, "type": t.name, "size": -1, "truncated": False, "entries": [], "source": "raw"}
    a = addr_of(v)
    if a: r["addr"] = a
    try:
        r["valType"] = str(t.template_argument(1 if maplike else 0))
        if maplike: r["keyType"] = str(t.template_argument(0))
    except Exception: pass
    rb, ls = kind in ("map", "multimap", "set", "multiset"), kind == "list"
    vis = visualizer(v)
    size = None
    try:
        if rb: size = int(v["_M_t"]["_M_impl"]["_M_node_count"])
        elif ls: size = int(v["_M_impl"]["_M_node"]["_M_size"])
        elif kind.startswith("unordered"): size = int(v["_M_h"]["_M_element_count"])
    except gdb.error: pass
    if size is None and vis is not None: size = printer_size(vis)
    if kind.startswith("unordered"):
        try: r["bucketCount"] = int(v["_M_h"]["_M_bucket_count"])
        except gdb.error: pass
    if size is not None: r["size"] = size
    trunc = size is not None and size > MAX_STL
    r["truncated"] = trunc
    why = None
    if rb or ls:                                         # --- node walk (identity = node address) ---
        try:
            targ = t.template_argument(2 if kind in ("set", "multiset") else 3) if rb else t.template_argument(1)
            if not str(targ).startswith("std::allocator<"): raise Unavailable("allocator %s is not std::allocator" % targ)
            if size is None or size < 0: raise Unavailable("size() unreadable")
            vt = v["_M_t"].type.strip_typedefs().template_argument(1) if rb else t.template_argument(0)
            off = storage_offset("std::_Rb_tree_node" if rb else "std::_List_node", vt)
            if rb: hdr, order, lk, root = walk_rb(v, size, MAX_STL)
            else: hdr, order = walk_list(v, size, MAX_STL)
            ents = []
            for n in order:
                val = gdb.Value(n + off).cast(vt.pointer()).dereference()
                e = entry((val["first"], val["second"]) if maplike else (None, val), objs, depth, maplike)
                e["id"] = hx(n); ents.append(e)
            if vis is not None:                          # cross-check the first entries against the printer: a wrong layout must not pass silently
                for (k, x), e in zip(lazy_children(vis, maplike, 4), ents):
                    if (maplike and read_val(k, {}, depth + 1) != e["key"]) or read_val(x, {}, depth + 1) != e["value"]:
                        raise Unavailable("node walk disagrees with the pretty-printer")
            if trunc:
                r["internal"] = None; r["internalError"] = "%d elements: the internal view needs at most %d" % (size, MAX_STL)
            elif rb:
                idx = {n: i for i, n in enumerate(order)}; ix = lambda p: -2 if p == hdr else idx.get(p, -1)
                for e, n in zip(ents, order): c, p, l, rr = lk[n]; e["n"] = [c, ix(p), ix(l), ix(rr)]
                r["internal"] = {"kind": "rb", "header": hx(hdr), "root": idx.get(root, -1)}
            else: r["internal"] = {"kind": "list", "header": hx(hdr)}
            r["entries"] = ents; r["source"] = "walk"
            return r
        except NotTracked as e:
            r["internal"] = None; r["internalError"] = str(e)
            if size != 0:
                r["unavailable"] = "contents not readable (container not constructed yet, already destroyed, or memory not tracked)"
                return r
        except Unavailable as e:
            r["internal"] = None; r["internalError"] = str(e)
        except gdb.error as e:
            r["internal"] = None; r["internalError"] = "walk failed: %s" % e
    if vis is not None:                                  # --- printer (identity = key / position) ---
        try:
            kids = lazy_children(vis, maplike, MAX_STL)
            r["entries"] = [entry(kv, objs, depth, maplike) for kv in kids]
            r["source"] = "printer"
            if kind.startswith("unordered") and size is not None: attach_hash(v, t, maplike, size, r, kids)
            elif kind == "deque" and size is not None: attach_deque(v, t, size, r, kids)
            if size is None: r["size"] = len(r["entries"])
            return r
        except Exception as e: why = "pretty-printer failed: %s" % e
    r["text"] = v.format_string(raw=True, max_elements=8)[:300]
    r["unavailable"] = why or ("libstdc++ pretty-printers are not available (no node walk for std::%s)" % kind)
    return r

def c_string(a, target):
    """`char*` / `const char*` (also signed/unsigned): the NUL-terminated text it points at (<= 40 chars, printable ASCII only), else None. Pure observation of memory the program owns."""
    try:
        tt = target.strip_typedefs()
        if tt.code not in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR) or tt.sizeof != 1 or "char" not in str(tt): return None
        _ext[0] = True                               # the text lives outside the object holding the pointer
        b = bytes(gdb.selected_inferior().read_memory(a, 41))
    except Exception:
        try: b = bytes(gdb.selected_inferior().read_memory(a, 1))
        except Exception: return None
    out = bytearray()
    for c in b:
        if c == 0: return out.decode("ascii")
        if not 32 <= c < 127: return None
        out.append(c)
    return out.decode("ascii") + "…" if len(out) == 40 else out.decode("ascii")

STRING_RE = re.compile(r"^std::(__cxx11::)?basic_string<")
def read_val(v, objs, depth=0):
    try:
        t = v.type.strip_typedefs()
        if t.code == gdb.TYPE_CODE_REF or t.code == gdb.TYPE_CODE_RVALUE_REF:
            _ext[0] = True
            return read_val(v.referenced_value(), objs, depth)
        if t.code == gdb.TYPE_CODE_PTR:
            a = int(v); kind, base, off = classify(a)
            if _ptrs[0] is not None: _ptrs[0].append(a)
            r = {"ptr": hx(a), "kind": kind, "to": tname(t.target())}
            cs = c_string(a, t.target()) if a else None
            if cs is not None: r["str"] = cs
            if kind in ("object", "freed"): r["obj"] = hx(base)
            if kind == "object":
                r["offset"] = off
                tt = t.target().strip_typedefs()
                if off == 0 and tt.code != gdb.TYPE_CODE_VOID and tt.code != gdb.TYPE_CODE_FUNC and not INTERNAL_NODE_RE.match(tname(t.target())):
                    discover(base, t.target(), objs)         # read after this value/object (MAX_OBJECTS is checked then, as before)
            return r
        if t.code == gdb.TYPE_CODE_ENUM: return str(v)
        if t.code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR): return int(v)
        if t.code == gdb.TYPE_CODE_BOOL: return bool(v)
        if t.code == gdb.TYPE_CODE_FLT: return fnum(float(v))
        if t.code == gdb.TYPE_CODE_ARRAY:
            lo, hi = t.range(); n = min(hi - lo + 1, MAX_ELEMS)
            r = {"kind": "array", "elemType": tname(t.target()), "elems": [read_val(v[lo + i], objs, depth + 1) for i in range(n)]}
            if addr_of(v): r["addr"] = addr_of(v)
            return r
        n = t.name or tname(v.type)
        if t.code == gdb.TYPE_CODE_STRUCT and ITER_RE.match(n): _ext[0] = True; return str(v)[:200]
        if t.code == gdb.TYPE_CODE_STRUCT and SP_RE.match(n): _ext[0] = True; register_inplace(v)
        if t.code == gdb.TYPE_CODE_STRUCT and depth < 6 and stl_kind(t): _ext[0] = True; return read_stl(v, t, stl_kind(t), objs, depth)
        if t.code == gdb.TYPE_CODE_STRUCT and n.startswith("std::vector<bool") and depth < 6: _ext[0] = True; return read_vector_bool(v)
        if t.code == gdb.TYPE_CODE_STRUCT and is_vector(t) and depth < 6:
            _ext[0] = True
            st, fi = v["_M_impl"]["_M_start"], v["_M_impl"]["_M_finish"]
            cap = int(v["_M_impl"]["_M_end_of_storage"] - st)
            cnt = min(int(fi - st), MAX_ELEMS)
            if int(st) != 0 and classify(int(st))[0] != "object":      # storage released/unknown: do not read it
                return {"kind": "vector", "elemType": str(t.template_argument(0)), "capacity": 0, "elems": [], "released": True}
            r = {"kind": "vector", "elemType": str(t.template_argument(0)), "capacity": cap,
                 "elems": [read_val((st + i).dereference(), objs, depth + 1) for i in range(cnt)]}
            if addr_of(v): r["addr"] = addr_of(v)
            return r
        if STRING_RE.match(n):                         # the type IS a std::string (not merely mentions one: std::pair<std::string, int> is a struct)
            _ext[0] = True
            return str(v)[:200]
        if t.code == gdb.TYPE_CODE_STRUCT and depth < 5:
            r = {"kind": "struct", "type": n, "fields": read_struct_fields(v, t, objs, depth)}
            try: r["addr"] = hx(int(v.address))
            except Exception: pass
            return r
        return str(v)[:200]
    except gdb.error as e:
        return "<unreadable: %s>" % e

_fk = {}
def file_key(sal):
    """`sal` is anything with a `.symtab` (a gdb Symtab_and_line, or a Symbol). "main" (the visualized file), "driver", the path relative to USER_DIR of
    another user file ("list.c", "include/util.h"), or None (library/system code: stepped over). Cached per symtab path (realpath is a syscall per call)."""
    if not sal.symtab: return None
    full = sal.symtab.fullname()
    if full in _fk: return _fk[full]
    p = os.path.realpath(full); k = None
    if p == SRC: k = "main"
    elif DRIVER and p == DRIVER: k = "driver"
    elif os.path.isfile(p):
        rel = os.path.relpath(p, USER_DIR)
        if not rel.startswith("..") and not os.path.isabs(rel): k = rel.replace(os.sep, "/"); k = "./" + k if k in ("main", "driver") else k
    _fk[full] = k
    return k

def file_path(fk): return SRC if fk == "main" else DRIVER if fk == "driver" else os.path.join(USER_DIR, fk)

GLOBALS = "(globals)"
def read_globals(sal, objs):
    """Variables with static storage declared in the user's source (file-scope, `static`), in declaration order. Returned as the locals of a pseudo-frame (fn "(globals)")."""
    out = []
    try:
        st = sal.symtab
        for blk in (st.global_block(), st.static_block()):
            for sym in blk:
                try:
                    if not sym.is_variable or not sym.symtab or file_key(sym) is None: continue
                except Exception: continue
                out.append((sym.line, sym.name, sym))
    except Exception: return {}
    g = {}
    for _, name, sym in sorted(out, key=lambda x: (x[0], x[1])):
        if name in g or name.startswith("__"): continue
        try: g[name] = read_top(sym.value(), objs)
        except Exception: pass
    return g

def user_depth(frames): return sum(1 for f in frames if f["fn"] != GLOBALS)

def stale_hidden(name, v):
    """A compiler-made local (`__for_range`, `__for_begin`, ...: names starting with __) read before its initialisation holds whatever the stack had.
    When what it refers to lies in a shared library's memory it is that leftover, never the program's data (a container or element the program
    iterates lives on the stack, the heap or the program's own data): it is not shown. Ordinary names are never filtered."""
    if not name.startswith("__"): return False
    try:
        t = v.type.strip_typedefs()
        if t.code in (gdb.TYPE_CODE_REF, gdb.TYPE_CODE_RVALUE_REF): a = int(v.referenced_value().address)
        elif t.code == gdb.TYPE_CODE_PTR: a = int(v)
        elif t.code == gdb.TYPE_CODE_STRUCT and t.fields() and t.fields()[0].type.strip_typedefs().code == gdb.TYPE_CODE_PTR: a = int(v[t.fields()[0]])   # iterators
        else: return False
        return a != 0 and gdb.solib_name(a) is not None
    except Exception: return False

def snapshot():
    read_log(); alloc_changed = bool(_changed); dropped = invalidate()
    touched, plain = _alog["touched"], _alog["plain"]; _alog["touched"], _alog["plain"] = set(), True
    mem_same, dirty = load_mem(alloc_changed, touched if plain else None); objs = {}; frames = []; gsal = None
    if alloc_changed: _aver[0] += 1
    _objs[0] = objs; del _stack[:]; del _roots[:]; _dirty_now[0] = False
    f = gdb.newest_frame()
    while f is not None:
        sal = f.find_sal(); fk = file_key(sal)
        if fk:
            loc = {}
            try:
                b = f.block()
                while b and not b.is_global:
                    for s in b:
                        if (s.is_variable or s.is_argument) and s.name not in loc:
                            v = s.value(f)
                            if not stale_hidden(s.name, v): loc[s.name] = read_top(v, objs)
                    if b.function: break
                    b = b.superblock
            except gdb.error: pass
            frames.append({"fn": f.name(), "file": fk, "line": sal.line, "locals": loc})
            if gsal is None or (fk in ("main", "driver") and file_key(gsal) not in ("main", "driver")): gsal = sal      # globals of the visualized file, also while another user file runs
        f = f.older()
    if gsal is not None:
        g = read_globals(gsal, objs)
        if g: frames.append({"fn": GLOBALS, "file": "main", "line": 0, "locals": g})
    # The object table is a function of the heap's bytes, the allocation table, the learned types and the ordered roots: when none of them changed
    # (a traversal loop moving a local pointer), the previous table is the answer, as the same dict. Uncacheable objects (their rendering reads other
    # memory) rule this out, as does any allocation change, including one made while reading values (make_shared).
    sig = tuple(tuple((b, tname(ty), g) for b, ty, g in kids) for kids in _roots)
    # Without a full walk: when no allocation changed and the last walk's table was fully cacheable, the table a full walk would build now is the
    # previous one with the changed objects re-read, provided (1) it would hold the same objects with the same types (same_mapping, or the walk
    # order itself is unchanged: roots_compatible) and (2) no re-read object points elsewhere than before (patch_table). Event order follows the
    # table's order, which can differ from a full walk's only when the roots differ; it matters only when two or more objects changed.
    if CACHE and not alloc_changed and not _dirty_now[0] and _prev["clean"] and _prev["objs"] is not None:
        ordered, mapping = roots_compatible(sig), same_mapping(sig)
        if ordered or mapping:
            if mem_same:
                _stats["reused"] += 1
                return {"frames": frames, "objects": _prev["objs"]}
            t = patch_table(dirty, ordered, mapping)
            if t is not None:
                _stats["patched"] += 1; _prev["objs"] = t
                return {"frames": frames, "objects": t}
    # Allocation changed by plain new/delete lines only (`n = new Node`, `delete d`): the table a full walk would build is the previous one with the
    # touched blocks and the re-read objects replaced (patch_alloc).
    if CACHE and alloc_changed and plain and not _dirty_now[0] and _prev["clean"] and _prev["objs"] is not None:
        t = patch_alloc(touched, dirty, dropped)
        if t is not None:
            _stats["allocPatched"] += 1; _prev["objs"] = t
            return {"frames": frames, "objects": t}
    _stats["walked"] += 1
    del _stack[:]; _objs[0] = objs
    _dirty_obj[0] = False; _multi[0] = False; prefix = []
    for kids in _roots: _stack.extend(reversed(kids)); drain(objs); prefix.append(len(objs))
    # Objects no longer reachable from any local stay visible (leaks, detached nodes): re-read by remembered type.
    live, freed = alloc_lists()
    for b, key in live:
        if key not in objs and b in known: _stack.append((b, known[b], False)); drain(objs)
    for b, key in freed:
        ty = known.get(b)
        if ty is None or key in objs: continue
        g = _ghosts.get(b)
        if g is None or g[0] is not ty or g[1]["size"] != allocs[b]["size"]: g = _ghosts[b] = (ty, {"type": tname(ty), "state": "FREED", "size": allocs[b]["size"]})
        objs[key] = g[1]
    _prev.update(sig=sig, objs=objs, clean=not _dirty_obj[0] and not _dirty_now[0], prefix=prefix, vis=None, multi=_multi[0], relinked=False)
    return {"frames": frames, "objects": objs}

def roots_compatible(sig):
    """Would a full walk from these roots visit the same objects in the same order as the last full walk did? The roots are each top-level
    value's discovered objects, in reading order (`sig`). True when the roots up to the first difference are the same, the last walk's roots
    from there on found no object of their own, and every object the new roots from there on point at was already found by the roots before
    them (so it is skipped). A local pointer moving along a structure (`p = p->next`) is the common case. Valid only while no object's children
    changed since that walk (patch_table checks this for the objects it re-reads)."""
    old, pre = _prev["sig"], _prev["prefix"]
    if old is None or _prev["relinked"]: return False       # a pointer changed since that walk: its order says nothing about the current one
    if sig == old: return True
    j, n = 0, min(len(sig), len(old))
    while j < n and sig[j] == old[j]: j += 1
    seen = pre[j - 1] if j else 0
    if pre and pre[-1] != seen: return False             # a later root of the last walk found objects of its own
    if _prev["vis"] is None: _prev["vis"] = set(itertools.islice(_prev["objs"], pre[-1] if pre else 0))
    vis = _prev["vis"]
    return all(hx(b) in vis for kids in sig[j:] for b, _, _ in kids)

def alloc_lists():
    """LIVE and FREED blocks of `allocs`, in its order, as (base, key); rebuilt only when the allocation table changed (its version)."""
    if _lists["ver"] != _aver[0]:
        lv, fr = [], []
        for b, i in allocs.items(): (lv if i["state"] == "LIVE" else fr if i["state"] == "FREED" else []).append((b, hx(b)))
        _lists.update(ver=_aver[0], live=lv, freed=fr)
        for b in [b for b in _ghosts if allocs.get(b, {}).get("state") != "FREED"]: del _ghosts[b]
    return _lists["live"], _lists["freed"]

def same_mapping(sig):
    """Would a full walk from these roots build a table with the same objects and types as the previous one (in whatever order)? Yes when every
    object the roots point at is already in the table as the cached entry read with the same type, no object was reached by two pointer types
    in the last walk (then the walk order would decide its type), and the table is below MAX_OBJECTS (the cap never drops an object). Then the
    roots reach only objects of the table (children unchanged), and the leftover pass adds the same remaining LIVE typed blocks."""
    prev = _prev["objs"]
    if _prev["multi"] or len(prev) >= MAX_OBJECTS: return False
    for kids in sig:
        for b, tn, _ in kids:
            c = _cache.get(b)
            if c is None or c[0] != tn or prev.get(c[6]) is not c[2]: return False
    return True

def patch_table(dirty, ordered, mapping):
    """Heap bytes changed but no allocation did (`p->val *= 2`, a swap of two values): re-read only the blocks whose bytes changed, into a copy
    of the previous table (same order). Exact only when every re-read object is still cacheable and discovers exactly the children it did before
    (same bases, types and gating): then the objects and their entries equal a full walk's. With `ordered` (roots_compatible) the order is the
    walk's too; otherwise at most one object may change (events follow the table's order, so a single event cannot be out of order).
    A re-read object whose pointers changed (`tail->next = n`) is accepted only with `mapping` (same_mapping) and when every object it now points
    at is already in the table as the cached entry read with that type: the objects and types stay those of a full walk (one that lost its last
    incoming pointer stays as a leftover, read by the same remembered type). The walk order may then differ: only one object may change, and
    roots_compatible is off until the next full walk.
    Returns None otherwise (the caller does the full walk; the re-read entries are then cache hits)."""
    prev = _prev["objs"]; upd = {}; relinked = False
    tmp = {}; _objs[0] = tmp; _dirty_obj[0] = False
    try:
        for b in dirty:
            c = _cache.get(b)
            key = hx(b)
            if key not in prev: continue                 # not in the table (never typed, or never reached): a full walk would not read it either
            if c is None or prev[key] is not c[2]: return None
            del _stack[:]
            read_heap(b, c[5], tmp)
            nc = _cache.get(b)
            if nc is c: continue                          # its bytes did not change (the dirty set is a superset): a cache hit, the same entry
            if nc is None or _dirty_now[0] or _dirty_obj[0]: return None
            if [(k, tname(t), g) for k, t, g in nc[3]] != [(k, tname(t), g) for k, t, g in c[3]]:
                if not mapping: return None
                for k, t, _ in nc[3]:
                    kc = _cache.get(k)
                    if kc is None or kc[0] != tname(t) or prev.get(kc[6]) is not kc[2]: return None
                relinked = True
            upd[key] = nc[2]
    finally:
        del _stack[:]; _objs[0] = None
    if not upd: return prev                          # only bytes between blocks changed (allocator bookkeeping): the same table
    if (relinked or not ordered) and len(upd) > 1: return None     # events would follow this table's order, which may differ from the walk's
    if relinked: _prev["relinked"] = True
    t = dict(prev); t.update(upd)
    if len(upd) == 1: _delta.update({"from": prev, "to": t, "keys": tuple(upd)})     # several keys: events follow the table's order, so diff visits it whole
    return t

_NONE = object()
def patch_alloc(touched, dirty, dropped):
    """Allocation status changed, by plain A/F lines only (no realloc, no make_shared child, no double free): build the table a full walk would build
    from the previous one (exact, from the last stop's table, whose LIVE entries are all cached). A full walk reads, from the roots, every object
    reachable through discovered pointers (the first pointer's type decides), then every other LIVE block of known type, then a ghost entry per FREED
    block of known type. Here only these are (re)read: objects of the previous table whose bytes changed (`dirty`) or whose cache entry was dropped
    (`dropped`: a pointer into a touched block), with the type they had, and LIVE blocks the roots or those objects point at that are not unchanged
    entries of the table (a new block, a touched one), with the pointer's type. Every other object of the table is an unchanged cached entry, so
    its children are unchanged entries too (a child that was touched would have dropped it). Exact only when every object is read with one type
    (each pointer to an object has the type of that object's entry), every re-read object is cacheable, and the table stays below MAX_OBJECTS.
    A touched block that ends LIVE and unreached is left out (A forgets its type); one that ends FREED gets its ghost entry when its type is known.
    The table keeps the previous order (new keys last), which a full walk's may not match: at most one entry may differ, and roots_compatible is
    off until the next full walk. Returns None otherwise; known types set while trying are restored (the full walk then reads with cache hits)."""
    prev = _prev["objs"]
    if _prev["multi"] or len(prev) >= MAX_OBJECTS - 1: return None
    tmp = {}; _objs[0] = tmp; _dirty_obj[0] = False
    types = {}; saved = {}

    def check():
        """Visits from a worklist (a chain of new objects must not use Python's stack). True when every object a full walk would read now is either an
        unchanged entry of the previous table read with its type, or was read here with the single type every pointer to it has."""
        work = []
        for b in sorted(set(dirty) | set(dropped)):           # objects of the table that must be re-read, with the type they had
            e = prev.get(hx(b))
            if b in touched or e is None or e["state"] != "LIVE": continue
            if known.get(b) is None: return False
            work.append((b, known[b]))
        for kids in reversed(_roots): work.extend((b, ty) for b, ty, _ in reversed(kids))
        while work:
            b, ty = work.pop()
            tn = tname(ty)
            if b in types:
                if types[b] != tn: return False
                continue
            key = hx(b); e = prev.get(key); c = _cache.get(b)
            if b not in touched and e is not None and c is not None and c[2] is e and b not in dirty:
                if c[0] != tn: return False
                continue
            if b not in touched and e is not None and e["state"] == "LIVE" and (known.get(b) is None or tname(known[b]) != tn): return False
            types[b] = tn
            if len(types) + len(prev) >= MAX_OBJECTS: return False
            saved.setdefault(b, known.get(b, _NONE))
            del _stack[:]
            read_heap(b, ty, tmp)
            nc = _cache.get(b)
            if nc is None or nc[2] is not tmp.get(key) or _dirty_obj[0] or _dirty_now[0]: return False
            work.extend((k, t) for k, t, _ in nc[3])
        return True

    try:
        try: ok = check()
        except Exception: ok = False                          # anything unexpected: the full walk decides
    finally:
        del _stack[:]; _objs[0] = None
    if not ok:
        for b, ty in saved.items():
            if ty is _NONE: known.pop(b, None)
            else: known[b] = ty
        return None
    upd = {}
    for b in types: upd[hx(b)] = tmp[hx(b)]
    for b in touched:
        key = hx(b); i = allocs.get(b)
        if i is not None and i["state"] == "LIVE": _ghosts.pop(b, None)     # as alloc_lists would: the ghost of a reused address is gone
        if b in types: continue
        if i is not None and i["state"] == "FREED" and known.get(b) is not None:
            ty = known[b]; g = _ghosts.get(b)
            if g is None or g[0] is not ty or g[1]["size"] != i["size"]: g = _ghosts[b] = (ty, {"type": tname(ty), "state": "FREED", "size": i["size"]})
            upd[key] = g[1]
        else: upd[key] = None
    upd = {k: v for k, v in upd.items() if v is not prev.get(k)}
    if not upd: return prev
    if sum(1 for k, v in upd.items() if v != prev.get(k)) > 1: return None     # an entry equal to the old one makes no event (it still replaces it: the cache holds it)
    t = dict(prev)
    for k, v in upd.items():
        if v is None: t.pop(k, None)
        else: t[k] = v
    if len(t) >= MAX_OBJECTS: return None
    _prev["relinked"] = True; _prev["vis"] = None
    _delta.update({"from": prev, "to": t, "keys": tuple(upd)})     # at most one of them makes events: their order does not matter
    return t

def slim(v):
    """local_changed carries old/new values only for the explanation text; a container's entries (up to MAX_STL, already in `frames`) are left out."""
    if isinstance(v, dict) and v.get("kind") == "stl":
        r = {k: v[k] for k in ("kind", "container", "type", "size", "truncated", "source", "addr") if k in v}; r["entries"] = []; return r
    return v

_delta = {"from": None, "to": None, "keys": ()}   # the last patched table (`to`), the table it was patched from, and every key whose entry differs between them

def diff(old, new):
    ev = []
    no, oo = new["objects"], old["objects"]
    if no is oo: items = ()                          # the same table: no object changed
    elif _delta["to"] is no and _delta["from"] is oo: items = [(k, no[k]) for k in _delta["keys"] if k in no]     # a patch: only its keys can differ (a removed key makes no event)
    else: items = no.items()
    for a, o in items:
        p = old["objects"].get(a)
        if o is p: continue                          # the same cached entry as at the previous stop: nothing changed
        if o["state"] == "LIVE" and (p is None or p["state"] != "LIVE"):
            e = {"type": "object_created", "addr": a, "obj_type": o["type"], "size": o["size"]}
            if "fields" in o: e["fields"] = o["fields"]
            if "chars" in o: e["chars"] = o["chars"]
            if "elems" in o: e["elems"] = o["elems"]
            ev.append(e)
        elif o["state"] == "FREED" and (p is None or p["state"] == "LIVE"):
            ev.append({"type": "object_freed", "addr": a})
        elif p and o["state"] == "LIVE" and p["state"] == "LIVE":
            for k, v in o.get("fields", {}).items():
                if p.get("fields", {}).get(k) != v: ev.append({"type": "field_changed", "addr": a, "field": k, "old": p.get("fields", {}).get(k), "new": v})
            for i, v in enumerate(o.get("elems", [])):
                pe = p.get("elems", [])
                if i >= len(pe) or pe[i] != v: ev.append({"type": "elem_changed", "addr": a, "index": i, "old": pe[i] if i < len(pe) else None, "new": v})
    if old["frames"] and new["frames"] and old["frames"][0]["fn"] == new["frames"][0]["fn"] and new["frames"][0]["fn"] != GLOBALS:
        of, nf = old["frames"][0]["locals"], new["frames"][0]["locals"]
        for k, v in nf.items():
            if of.get(k) != v: ev.append({"type": "local_changed", "var": k, "old": slim(of.get(k)), "new": slim(v)})
    og = next((f for f in old["frames"] if f["fn"] == GLOBALS), None); ng = next((f for f in new["frames"] if f["fn"] == GLOBALS), None)
    if og and ng:
        for k, v in ng["locals"].items():
            if og["locals"].get(k) != v: ev.append({"type": "local_changed", "var": k, "old": slim(og["locals"].get(k)), "new": slim(v)})
    return ev

def vdiff(o, n):
    """Structural patch turning value `o` into `n` (both JSON-like). Markers `$o` (changed keys / indices), `$x` (removed keys), `$l` (new list length):
    C++ identifiers cannot contain `$`, so a patch is never confused with a value. Anything else is sent whole."""
    if isinstance(o, dict) and isinstance(n, dict):
        r = {"$o": {k: (vdiff(o[k], v) if k in o else v) for k, v in n.items() if k not in o or o[k] != v}}
        rm = [k for k in o if k not in n]
        if rm: r["$x"] = rm
        return r
    if isinstance(o, list) and isinstance(n, list):
        return {"$l": len(n), "$o": {str(i): (vdiff(o[i], n[i]) if i < len(o) else n[i]) for i in range(len(n)) if i >= len(o) or o[i] != n[i]}}
    return n

def delta_value(o, n):
    if isinstance(n, (dict, list)) and type(o) is type(n):
        p = vdiff(o, n)
        if len(json.dumps(p, separators=(",", ":"))) < len(json.dumps(n, separators=(",", ":"))): return p
    return n

_last_frames = []
def encode_frames(frames):
    """Schema v4: a frame whose outer-indexed predecessor (same depth from the outermost frame, same fn/file) exists is sent as a delta:
    `{"fn","file","line","d":1,"locals":{only new/changed, container values as structural patches (vdiff)},"keys":[all names, only if the set/order changed]}`. Decoded by core `parseTrace`."""
    global _last_frames
    out, n, m = [], len(frames), len(_last_frames)
    for i, f in enumerate(frames):
        j = m - n + i
        p = _last_frames[j] if 0 <= j < m else None
        if p is not None and p["fn"] == f["fn"] and p["file"] == f["file"]:
            pl, fl = p["locals"], f["locals"]
            d = {"fn": f["fn"], "file": f["file"], "line": f["line"], "d": 1, "locals": {k: (delta_value(pl[k], v) if k in pl else v) for k, v in fl.items() if k not in pl or pl[k] != v}}
            if list(fl) != list(pl): d["keys"] = list(fl)
            out.append(d)
        else: out.append(f)
    _last_frames = frames
    return out

def phase(name):
    """Startup progress on gdb's stderr, until the first step is written: a run that times out before its first step reports how far it got
    (otherwise a hang there leaves no trace at all). DSV_TEST_HANG_AT=<name>: test hook, stall at that phase."""
    sys.stderr.write("dsv-phase: %s\n" % name); sys.stderr.flush()
    if name == "stopped at main" and E.get("DSV_TEST_REPORT_MASKS") == "1":     # test hook: each thread's blocked-signal mask
        for t in sorted(os.listdir("/proc/self/task")):
            try:
                st = open("/proc/self/task/%s/status" % t).read(); comm = open("/proc/self/task/%s/comm" % t).read().strip()
                sys.stderr.write("dsv-mask: %s %d %s %s\n" % (t, os.getpid(), re.search(r"SigBlk:\s*([0-9a-f]+)", st).group(1), comm))
            except OSError: pass
        sys.stderr.flush()
    if E.get("DSV_TEST_HANG_AT") == name: time.sleep(3600)

def write(rec):
    if rec.get("kind") == "step" and sub["cut"]: rec["subCut"] = sub["cut"]; sub["cut"] = None     # first record after a budget cut: the rest was shown whole
    if rec.get("kind") == "step" and os.environ.get("DSV_NO_DELTA") != "1": rec["frames"] = encode_frames(rec["frames"])
    rec["schema"] = SCHEMA; OUT.write(json.dumps(rec, separators=(",", ":"), allow_nan=False) + "\n"); OUT.flush()

# --- M9: sub-line stepping. Internal breakpoints at the DWARF rows (statements) of the line being executed; `step` is interrupted at each,
# a snapshot is taken (dropped when nothing changed) and `step` continues. Breakpoints are removed on every way a step can end (disarm_all). ---
sub = {"table": None, "failed": None, "bias": None, "ok": {}, "run": 0, "steps": 0, "dropped": 0, "truncated": 0, "budget": False, "live": 0, "arch": None, "note": None, "trunc_lines": [], "dropped_by": {}, "cut": None, "quiet": {}, "disarmed": []}
DISARM_AFTER = 8     # a line whose sub-stops were all dropped as unchanged in this many consecutive executions is not armed again (this run)
armed = []          # contexts of the lines being executed, outermost first; every context's frame is a strict ancestor of the next one's

def sub_log(msg):
    sub["note"] = sub["note"] or msg
    sys.stderr.write("dsv: " + msg + "\n"); sys.stderr.flush()

def sub_init():
    """Parse the line rows once per binary (this process traces exactly one). Any failure disables sub-stepping for the run, with the reason logged."""
    if sub["table"] is not None or sub["failed"]: return
    try:
        sys.path.insert(0, E.get("DSV_TRACER_DIR") or os.path.dirname(os.path.abspath(globals().get("__file__", "."))))
        import linetable
        sub["lt"] = linetable
        sub["arch"] = gdb.selected_inferior().architecture().name() if hasattr(gdb.Inferior, "architecture") else "unknown"
        if sub["arch"] != "i386:x86-64": sub_log("sub-stepping not verified on %s (enabled anyway)" % sub["arch"])
        prog = E.get("DSV_LINETABLE_FILE") or gdb.current_progspace().filename       # DSV_LINETABLE_FILE: test hook
        sub["table"] = linetable.Table(linetable.read_rows(prog))
    except Exception as e: sub["failed"] = "line table unavailable: %s" % (e,)
    if sub["failed"]: sub_log("sub-stepping off (%s); lines are read whole" % sub["failed"])

_src_lines = {}
def is_header(fk, line):
    try:
        if fk not in _src_lines: _src_lines[fk] = open(file_path(fk), encoding="utf8", errors="replace").read().split("\n")
        t = _src_lines[fk]
        return 0 < line <= len(t) and sub["lt"].is_loop_header(t[line - 1])
    except Exception: return False

def sub_bias(sal, fname):
    ok = sub["ok"]
    if fname in ok: return ok[fname]
    b = None
    try:
        g = [(it.line, it.pc) for it in sal.symtab.linetable()]
        b = sub["lt"].find_bias(g, sub["table"], fname)
    except Exception: b = None
    ok[fname] = b
    if b is None: sub_log("line table of %s does not match gdb's; its lines are read whole" % fname)
    return b

_bounds = {}
def insn_boundaries(pc):
    """Start addresses of the instructions of the function that contains pc (cached per function); None when unknown. A breakpoint anywhere else lands INSIDE an instruction:
    gdb writes int3 into its bytes and the CPU runs corrupted code (this once made a `new` expression's cleanup `operator delete` run), so a row is armed only at one of these."""
    try:
        blk = gdb.block_for_pc(pc)
        while blk is not None and blk.function is None: blk = blk.superblock
        if blk is None: return None
        if blk.start not in _bounds: _bounds[blk.start] = {i["addr"] for i in gdb.selected_frame().architecture().disassemble(blk.start, blk.end - 1)}
        return _bounds[blk.start]
    except Exception: return None

class RowBp(gdb.Breakpoint):
    def __init__(self, addr, ctx):
        self.ctx = ctx
        super().__init__("*0x%x" % addr, internal=True); sub["live"] += 1
    def stop(self):
        c = self.ctx
        try:
            if c["off"] or gdb.newest_frame() != c["frame"]: return False      # another frame (recursion) or already over budget: let `step` run on
            if sub["run"] >= SUB_RUN: sub["budget"] = True; c["off"] = True; sub["cut"] = sub["cut"] or {"why": "run", "limit": SUB_RUN}; return False
            if c["n"] >= SUB_LINE: c["trunc"] = True; c["off"] = True; sub["truncated"] += 1; sub["trunc_lines"].append([c["file"], c["line"]]); sub["cut"] = sub["cut"] or {"why": "line", "limit": SUB_LINE, "line": c["line"]}; return False
            c["n"] += 1; sub["run"] += 1; c["hit"] = True
            return True
        except Exception: return False

def disarm(c, final=False):
    if not final and not c["off"] and c["n"] > 0:           # an execution of the line that had stops: learn whether they ever showed anything
        key = (c["file"], c["line"])
        if c["emitted"] > 0: sub["quiet"][key] = 0
        else:
            sub["quiet"][key] = sub["quiet"].get(key, 0) + 1
            if sub["quiet"][key] >= DISARM_AFTER and key not in sub["disarmed"]: sub["disarmed"].append(key)
    for b in c["bps"]:
        try: b.delete()
        except Exception: pass
        sub["live"] -= 1
    c["bps"] = []

def disarm_all():
    while armed: disarm(armed.pop(), final=True)

def frame_is_strict_ancestor(anc, f):
    try:
        o = f.older()
        while o is not None:
            if o == anc: return True
            o = o.older()
    except gdb.error: pass
    return False

def sub_col(sal, pc):
    """Column (1-based, 0 = unknown) of the statement row at pc, for the highlight of the statement about to run."""
    try:
        fname = os.path.basename(sal.symtab.filename); b = sub["ok"].get(fname)
        return sub["table"].col(pc - b, fname, sal.line) if b is not None else 0
    except Exception: return 0

def reconcile_and_arm(fk, sal):
    """Called at every normal line arrival: contexts that are not strict ancestors of the current frame are over (disarmed); the line's rows are armed."""
    f = gdb.newest_frame()
    while armed and not frame_is_strict_ancestor(armed[-1]["frame"], f): disarm(armed.pop())
    if not SUBSTEP or sub["failed"] or sub["budget"]: return 0
    sub_init()
    if sub["failed"]: return 0
    fname = os.path.basename(sal.symtab.filename)
    b = sub_bias(sal, fname)
    if b is None: return 0
    shift = int(E.get("DSV_TEST_ARM_SHIFT") or 0)           # DSV_TEST_ARM_SHIFT: test hook, arm every address this many bytes off (exercises insn_boundaries)
    addrs = [a + b + shift for a in sub["table"].after(gdb.selected_frame().pc() - b, fname, sal.line)]
    if not addrs: return 0                                 # single-statement lines keep today's behaviour
    ib = insn_boundaries(gdb.selected_frame().pc())
    if ib is None or any(a not in ib for a in addrs):      # never arm inside an instruction (see insn_boundaries): the line is read whole
        sub_log("row addresses of %s:%d are not instruction boundaries; the line is read whole" % (fname, sal.line)); return 0
    if (fk, sal.line) in sub["disarmed"]: return 0         # its stops were all unchanged, 8 executions in a row (never re-armed)
    if is_header(fk, sal.line): return 0                   # `for (...) {` / `while (...)` with the body on other lines: its stops only repeat the body's first state
    c = {"frame": f, "file": fk, "line": sal.line, "bps": [], "n": 0, "emitted": 0, "off": False, "hit": False, "trunc": False}
    armed.append(c)
    for a in addrs: c["bps"].append(RowBp(a, c))
    return sub_col(sal, gdb.selected_frame().pc())

def take_hit():
    """The context whose row breakpoint stopped the last `step` (contexts above it belong to frames that are gone)."""
    for i, c in enumerate(armed):
        if c["hit"]:
            c["hit"] = False
            while len(armed) > i + 1: disarm(armed.pop())
            return c
    return None

def end(reason, code=None, message=None, **extra):
    disarm_all()
    r = {"kind": "end", "reason": reason, "exitCode": code}
    r["subStep"] = {"enabled": SUBSTEP and not sub["failed"], "arch": sub["arch"], "subSteps": sub["steps"], "dropped": sub["dropped"], "truncatedLines": sub["truncated"],
                    "budgetExceeded": sub["budget"], "armedAtEnd": sub["live"], "truncated": sub["trunc_lines"][:20], "disarmedLines": [list(k) for k in sub["disarmed"][:20]],
                    "droppedByLine": [[l, c] for l, c in sorted(sub["dropped_by"].items(), key=lambda x: -x[1])[:5]]}
    if sub["failed"] or sub["note"]: r["subStep"]["note"] = sub["failed"] or sub["note"]
    r["snapshots"] = dict(_stats)
    if message: r["message"] = message
    r.update(extra)
    if double_frees: r["doubleFrees"] = double_frees
    write(r); OUT.close()

# --- watchdog: a single `step` that never returns (one-line loop) is interrupted with SIGINT ---------------------------
deadline = [None]; stalled = [False]
def watchdog():
    while True:
        time.sleep(0.2)
        d = deadline[0]
        if d is not None and time.time() > d:
            deadline[0] = None; stalled[0] = True
            try: os.kill(gdb.selected_inferior().pid, signal.SIGINT)
            except Exception: pass
def start_thread(fn, name):
    """Start a helper thread with ALL signals blocked. gdb waits for the program's stops in sigsuspend on its main thread; a Python thread that does
    not block SIGCHLD can receive that process-directed signal instead, and gdb then waits forever (seen: ~1 run in 2000 under load hung before
    its first step, the program in ptrace stop, gdb in sigsuspend). gdb >= 13 has gdb.block_signals() for exactly this; older gdb: by hand."""
    def run():
        try:                                                         # named in ps / eu-stack / tests (Python < 3.14 does not set the native name)
            with open("/proc/thread-self/comm", "w") as f: f.write("dsv-" + name)
        except OSError: pass
        fn()
    t = threading.Thread(target=run, name="dsv-" + name, daemon=True)
    if hasattr(gdb, "block_signals"):
        with gdb.block_signals(): t.start()
        return
    old = signal.pthread_sigmask(signal.SIG_BLOCK, signal.valid_signals())     # the new thread inherits this mask
    try: t.start()
    finally: signal.pthread_sigmask(signal.SIG_SETMASK, old)
start_thread(watchdog, "watchdog")

def alive():
    inf = gdb.selected_inferior()
    return inf.is_valid() and inf.pid != 0

last_signal = [None]; exit_info = [None]
def on_stop(ev):
    if isinstance(ev, gdb.SignalEvent): last_signal[0] = ev.stop_signal
def on_exit(ev): exit_info[0] = ev.exit_code if hasattr(ev, "exit_code") else None
gdb.events.stop.connect(on_stop); gdb.events.exited.connect(on_exit)

def exit_code():
    return exit_info[0]

def depth_end(cur):
    """Runaway recursion: every stop reads every frame, so a deep stack makes each stop slower and the run would end at the time limit, far from the cause."""
    d = user_depth(cur["frames"])
    if not MAX_DEPTH or d <= MAX_DEPTH: return False
    fr = cur["frames"][0]
    end("depth_limit", None, "recursion deeper than %d calls in %s (infinite recursion? if it is intended, raise dsv.maxDepth)" % (MAX_DEPTH, fr["fn"]), line=fr["line"], file=fr["file"], fn=fr["fn"], depth=d)
    return True

def crash_end(prev, n):
    """A fatal signal stopped the program: record the state at the innermost user frame and end. Called after EVERY way the program can stop (step,
    finish, an error while a signal is pending): the program is never resumed after it (resuming would deliver the signal and let it die unseen,
    as an uncaught C++ exception did: SIGABRT inside libstdc++'s terminate handler, then `finish` resumed it)."""
    if not (last_signal[0] and last_signal[0] != "SIGINT" and alive()): return False
    sig = last_signal[0]; last_signal[0] = None
    snap = snapshot(); f0 = snap["frames"][0] if snap["frames"] else None
    if f0:
        write({"kind": "step", "step": n, "fn": f0["fn"], "file": f0["file"], "line": f0["line"], "depth": user_depth(snap["frames"]),
               "frames": snap["frames"], "events": diff(prev, snap)})
    end("crashed", None, "program received signal " + sig, signal=sig, line=f0["line"] if f0 else None, **({"file": f0["file"]} if f0 else {}))
    return True

def main():
    phase("setup")
    gdb.execute("set pagination off"); gdb.execute("set confirm off"); gdb.execute("set print thread-events off")
    # Preload via exec-wrapper, not `set environment`: gdb starts the program through /bin/sh, and a shim loaded into that shell
    # would claim the log (root pid) and then be disabled in the exec'd program. The wrapper runs after the shell.
    gdb.execute("set exec-wrapper env LD_PRELOAD=%s DSV_ALLOC_LOG=%s" % (E["DSV_SHIM"], LOG))
    gdb.execute("break main")
    # argv and stdin of the program. The shell gdb starts it with parses the command line, so every word is quoted; a newline/CR/NUL would end the command and start another one: refused.
    args = json.loads(E.get("DSV_ARGS") or "[]")
    if any(re.search(r"[\n\r\0]", a) for a in args): return end("error", None, "an argument contains a control character (newline, carriage return or NUL)")
    err = " 2> %s" % shlex.quote(E["DSV_PROG_ERR"]) if E.get("DSV_PROG_ERR") else ""        # the program's stderr, apart from gdb's own messages
    phase("run")
    gdb.execute("run %s > %s%s < %s" % (" ".join(shlex.quote(a) for a in args), shlex.quote(E["DSV_PROG_OUT"]), err, shlex.quote(E.get("DSV_STDIN") or "/dev/null")), to_string=True)
    # C++ exceptions: gdb follows `step` through a throw only when it finds `_Unwind_DebugHook` in libgcc_s, which Ubuntu's stripped libgcc_s lacks (the
    # program then runs to its end from the throw, and the trace stops there). A breakpoint where a handler is entered makes the stop explicit: the main
    # loop's non-user branch `finish`es out of libstdc++ until it is back in traced user code (the handler: the trace continues there) or keeps
    # finishing silently when the handler is in code that is not traced (caught inside a call that is stepped over: no extra stops).
    if E.get("DSV_NO_CATCH_BP") != "1":                  # DSV_NO_CATCH_BP: test hook, behave as before
        try: gdb.Breakpoint("__cxa_begin_catch", internal=True)
        except gdb.error: pass                           # C program / static libstdc++: nothing to catch
    phase("stopped at main")
    prev = {"frames": [], "objects": {}}; n = 0; hit = None; subk = 0
    while True:
        if n >= MAX_STEPS: return end("step_limit", None, "stopped after %d steps" % n)
        try:
            sal = gdb.selected_frame().find_sal()
            if not file_key(sal):
                if n == 0: phase("finish out of non-user code")
                deadline[0] = time.time() + STALL_SECONDS
                try: gdb.execute("finish", to_string=True)
                finally: deadline[0] = None
                if crash_end(prev, n): return
                continue
            if n == 0: phase("first snapshot")
            cur = snapshot(); fr = cur["frames"][0]
            if hit is not None:
                if cur["frames"] == prev["frames"] and (cur["objects"] is prev["objects"] or cur["objects"] == prev["objects"]): sub["dropped"] += 1; sub["dropped_by"][sal.line] = sub["dropped_by"].get(sal.line, 0) + 1       # nothing changed here: not a stop worth showing
                else:
                    hit["emitted"] += 1; subk = hit["emitted"]; sub["steps"] += 1
                    rec = {"kind": "step", "step": n, "sub": subk, "fn": fr["fn"], "file": fr["file"], "line": sal.line, "depth": user_depth(cur["frames"]),
                           "frames": cur["frames"], "events": diff(prev, cur)}
                    col = sub_col(sal, gdb.selected_frame().pc())
                    if col > 0: rec["col"] = col
                    write(rec)
                    n += 1; prev = cur
                    if depth_end(cur): return
                hit = None
            else:
                subk = 0; col = 0
                if n == 0: phase("arm")
                try: col = reconcile_and_arm(file_key(sal), sal) or 0
                except Exception as e: sub_log("sub-stepping error: %r" % (e,))
                rec = {"kind": "step", "step": n, "fn": fr["fn"], "file": fr["file"], "line": sal.line, "depth": user_depth(cur["frames"]),
                       "frames": cur["frames"], "events": diff(prev, cur)}
                if col > 0: rec["col"] = col                # the first statement of a split line
                write(rec)
                if n == 0: phase("first step written")
                n += 1; prev = cur
                if depth_end(cur): return
            stalled[0] = False; deadline[0] = time.time() + STALL_SECONDS
            try: out = gdb.execute("step", to_string=True)
            finally: deadline[0] = None
            hit = take_hit()
            if stalled[0] and alive():
                return end("stalled", None, "execution stayed on line %d for more than %.0fs (tight loop on a single line?)" % (sal.line, STALL_SECONDS), line=sal.line)
            if crash_end(prev, n): return
        except gdb.error as e:
            if crash_end(prev, n): return
            if not alive(): return end("exited", exit_code())
            return end("error", None, str(e))

try: main()
except Exception as e:
    try: end("error", None, "tracer failure: %r" % e)
    except Exception: pass
