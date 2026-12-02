import { useEffect, useMemo, useState } from "react";
import type { Trace, FileKey } from "../../../core/events/types.ts";
import { History } from "../../../core/snapshots/history.ts";
import { interpret } from "../../../core/adapters/index.ts";
import { foldScene, FOLD_THRESHOLD } from "../../../core/adapters/fold.ts";
import { usePlayback } from "../hooks/usePlayback.ts";
import { SceneView } from "../visualizers/SceneView.tsx";
import { Controls } from "../timeline/Timeline.tsx";
import { Inspector, Insights, SourcePanel, StepPanel, Variables } from "./Panels.tsx";

type Tab = "step" | "vars" | "inspect" | "insights";
export type StlView = Record<string, "logical" | "internal">;
export interface ViewerProps { stlView?: StlView; onStlView?(key: string, mode: "logical" | "internal"): void; fileName: string; sources: Record<string, string>; trace: Trace; programOutput: string; programStderr?: string; initialStep?: number; onStep?(file: FileKey, line: number): void; }

export function Viewer(p: ViewerProps) {
  const history = useMemo(() => new History(p.trace), [p.trace]);
  const pb = usePlayback(history.length, p.initialStep);
  const [sel, setSel] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("step");
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());   // scenes the user asked to see whole
  const [zoom, setZoom] = useState<Readonly<Record<string, number>>>({});
  const state = useMemo(() => (history.length ? history.stateAt(pb.index) : null), [history, pb.index]);
  const scenes = useMemo(() => (state ? interpret(state, undefined, { stlView: p.stlView }).scenes : []), [state, p.stlView]);
  const srcLines = useMemo(() => Object.fromEntries(Object.entries(p.sources).map(([k, v]) => [k, v.split("\n")])), [p.sources]);
  useEffect(() => { if (state) p.onStep?.(state.file, state.line); }, [state?.step]);        // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT" || (e.target as HTMLElement).tagName === "SELECT") return;
      if (e.key === "ArrowRight") pb.next(); else if (e.key === "ArrowLeft") pb.prev(); else if (e.key === " ") { e.preventDefault(); pb.toggle(); } else if (e.key === "Home") pb.reset();
      else if (e.key === "End") pb.setIndex(history.length - 1);
      else if (e.key === "PageDown") pb.setIndex(pb.index + 10); else if (e.key === "PageUp") pb.setIndex(pb.index - 10);
      else if (e.key === "]") pb.setIndex(history.nextHeapChange(pb.index, 1) ?? history.length - 1); else if (e.key === "[") pb.setIndex(history.nextHeapChange(pb.index, -1) ?? 0);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });
  if (!state) return <div className="note">The program ran, but no line of this file was executed. {p.programOutput && <pre>{p.programOutput}</pre>}{p.programStderr && <pre className="stderr">{p.programStderr}</pre>}</div>;
  // A pointer cell selects its pointee when that object is drawn in some scene, else the cell itself.
  const pickNode = (id: string | null, fallback?: string) => { const shown = id !== null && scenes.some((s) => s.nodes.some((n) => n.id === id)); setSel(id === null ? null : shown ? id : fallback ?? id); if (id) setTab("inspect"); };
  return (
    <div className="layout">
      <SourcePanel sources={p.sources} fileName={p.fileName} file={state.file} line={state.line} col={history.steps[state.step]?.col} executedCol={state.cause ? history.steps[state.cause.step]?.col : undefined} executed={state.cause ? { file: state.cause.file, line: state.cause.line } : null} />
      <section className="center" aria-label="Data structures">
        {scenes.length === 0 && <p className="muted pad">No recognised data structure is alive at this step. Variables are in the right panel.</p>}
        {scenes.map((s) => {
          const whole = unfolded.has(s.id), f = whole ? { scene: s, hidden: 0 } : foldScene(s, { keep: sel ? [sel] : [] });
          const toggle = () => setUnfolded((u) => { const n = new Set(u); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; });
          const fold = f.hidden > 0 ? { hidden: f.hidden, total: s.nodes.length, folded: true, toggle } : whole && s.nodes.length > FOLD_THRESHOLD ? { hidden: 0, total: s.nodes.length, folded: false, toggle } : undefined;
          return <SceneView key={s.id} scene={f.scene} selected={sel} onSelect={pickNode} onView={p.onStlView} fold={fold} zoom={zoom[s.id] ?? 1} onZoom={(z) => setZoom((m) => ({ ...m, [s.id]: z }))} />;
        })}
      </section>
      <aside className="side" aria-label="State">
        <nav className="tabs">{(["step", "vars", "inspect", "insights"] as Tab[]).map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{{ step: "Step", vars: "Variables", inspect: "Inspector", insights: "Insights" }[t]}</button>)}</nav>
        {tab === "step" && <StepPanel state={state} sources={srcLines} />}
        {tab === "vars" && <Variables state={state} />}
        {tab === "inspect" && <Inspector state={state} scenes={scenes} selected={sel} onJump={pb.setIndex} />}
        {tab === "insights" && <Insights history={history} sources={p.sources} onJump={pb.setIndex} />}
        {p.programOutput && <details><summary>Program output</summary><pre>{p.programOutput}</pre></details>}
        {p.programStderr && <details open={p.trace.end?.reason === "crashed"}><summary>Program errors (stderr)</summary><pre className="stderr">{p.programStderr}</pre></details>}
      </aside>
      <Controls history={history} pb={pb} />
    </div>
  );
}
