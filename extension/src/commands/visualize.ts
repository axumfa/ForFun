import * as path from "node:path";
import * as vscode from "vscode";
import * as fs from "node:fs";
import { runTrace, RunnerError, languageOf, resolveStdinFile, userFilePath, type CompilerDiagnostic, type RunnerConfig } from "../execution/runner.ts";
import { VisualizerPanel } from "../communication/panel.ts";
import { analyzeSource } from "../../../core/analysis/static.ts";
import { setupTemplate, setupPrompt } from "./templates.ts";
import type { Logger } from "../logger.ts";

export function readConfig(ctx: vscode.ExtensionContext, entry?: { setup: string }, sourceFile?: string): RunnerConfig {
  const c = vscode.workspace.getConfiguration("dsv");
  return {
    engineDir: path.join(ctx.extensionPath, "engine"),
    compiler: c.get("compiler", "g++"), gdb: c.get("gdb", "gdb"), std: c.get("cppStandard", "c++17"),
    extraFlags: c.get<string[]>("extraCompilerFlags", []),
    cCompiler: c.get("cCompiler", "gcc"), cStd: c.get("cStd", "c11"), extraCFlags: c.get<string[]>("extraCFlags", []),
    compileTimeoutMs: c.get("compileTimeoutMs", 60000), runTimeoutMs: c.get("runTimeoutMs", 60000),
    maxSteps: c.get("maxSteps", 20000), maxDepth: c.get("maxDepth", 300), maxOutputBytes: 1 << 20,
    subSteps: c.get("subSteps", true), maxSubStepsPerLine: c.get("maxSubStepsPerLine", 64), maxSubStepsPerRun: c.get("maxSubStepsPerRun", 5000),
    maxMemoryMB: c.get("maxMemoryMB", 4096), isolateNetwork: c.get("isolateNetwork", true), sandbox: c.get<"off" | "auto">("sandbox", "auto"), entry,
    extraSources: c.get<string[]>("sources", []), linkSiblings: c.get("linkSiblings", true),
    args: c.get<string[]>("args", []), stdin: c.get("stdin", ""), stdinFile: sourceFile ? resolveStdinFile(c.get("stdinFile", ""), sourceFile) : undefined,
  };
}

interface Pick extends vscode.QuickPickItem { kind_: "main" | "function" | "class"; name: string; params?: string; typedef?: boolean; }

function choose(doc: vscode.TextDocument, cursor: vscode.Position): Thenable<Pick | undefined> {
  const a = analyzeSource(doc.getText());
  const items: Pick[] = [{ label: "$(play) Run the whole program (main)", description: "", kind_: "main", name: "main" }];
  const line = cursor.line + 1;
  const fns = a.functions.filter((f) => f.name !== "main").map<Pick>((f) => ({ label: `$(symbol-function) ${f.name}()`, description: `line ${f.line}`, detail: f.params ? `(${f.params})` : "", kind_: "function", name: f.name, params: f.params }));
  const cls = a.structs.map<Pick>((s) => ({ label: `$(symbol-class) ${s.name}`, description: `line ${s.line} — ${s.guess}`, kind_: "class", name: s.name, typedef: s.typedef }));
  const here = a.functions.find((f) => f.line <= line && line <= f.endLine && f.name !== "main");
  items.push(...fns.sort((x, y) => Number(y.name === here?.name) - Number(x.name === here?.name)), ...cls);
  return vscode.window.showQuickPick(items, { title: "Visualize which code?", placeHolder: "Pick main, a function or a class to call from a generated driver" });
}

/** Compile errors as editor diagnostics (squiggles + Problems panel), grouped by file; files that do not exist (the generated driver) are skipped. */
function showDiagnostics(coll: vscode.DiagnosticCollection, list: CompilerDiagnostic[]): number {
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const d of list) {
    if (!fs.existsSync(d.file)) continue;
    const line = Math.max(d.line - 1, 0), col = Math.max(d.col - 1, 0);
    const sev = d.severity === "error" ? vscode.DiagnosticSeverity.Error : d.severity === "warning" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
    const diag = new vscode.Diagnostic(new vscode.Range(line, d.col ? col : 0, line, d.col ? col + 1 : Number.MAX_SAFE_INTEGER), d.message, sev);
    diag.source = "dsv (gcc)";
    byFile.set(d.file, [...(byFile.get(d.file) ?? []), diag]);
  }
  for (const [f, ds] of byFile) coll.set(vscode.Uri.file(f), ds);
  return byFile.size;
}

export async function visualize(ctx: vscode.ExtensionContext, log: Logger, diagnostics?: vscode.DiagnosticCollection): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.isUntitled || !/^(cpp|c)$/.test(editor.document.languageId)) {
    void vscode.window.showErrorMessage("Data Structure Visualizer: open a saved C or C++ file first.");
    return;
  }
  const pick = await choose(editor.document, editor.selection.active);
  if (!pick) return;
  let entry: { setup: string } | undefined;
  if (pick.kind_ !== "main") {
    const key = `setup:${editor.document.fileName}:${pick.name}`;
    const lang = languageOf(editor.document.fileName), tp = setupPrompt(lang);
    const template = ctx.workspaceState.get<string>(key) ?? setupTemplate({ kind_: pick.kind_, name: pick.name, params: pick.params, typedef: pick.typedef }, lang);
    const setup = await vscode.window.showInputBox({
      title: tp.title, value: template, valueSelection: [0, 0], ignoreFocusOut: true, prompt: tp.prompt,
      validateInput: (v) => (v.trim() ? undefined : "Enter at least one statement"),
    });
    if (setup === undefined) return;
    await ctx.workspaceState.update(key, setup);
    entry = { setup };
  }
  await editor.document.save();
  const file = editor.document.fileName;
  const panel = VisualizerPanel.show(ctx);
  panel.post({ type: "loading", message: `Compiling and tracing ${path.basename(file)}…` });
  const deco = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"), overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.findMatchForeground") });
  panel.onStep = (m) => {   // highlight the line in whichever user file it belongs to (schema v6 keys); clear it everywhere else
    const target = userFilePath(file, m.file);
    for (const ed of vscode.window.visibleTextEditors) ed.setDecorations(deco, target && ed.document.uri.fsPath === target ? [new vscode.Range(m.line - 1, 0, m.line - 1, 0)] : []);
  };
  const t0 = Date.now();
  diagnostics?.clear();
  try {
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Tracing execution", cancellable: true }, (_p, token) => {
      const ac = new AbortController(); token.onCancellationRequested(() => ac.abort());
      return runTrace(file, readConfig(ctx, entry, file), undefined, ac.signal);
    });
    log.info("trace.ok", { file, linked: r.linkedFiles, steps: r.trace.steps.length, end: r.trace.end?.reason, ms: Date.now() - t0, entry: entry ? pick.name : "main" });
    panel.post({ type: "trace", id: Date.now(), fileName: path.basename(file), sources: r.sources, trace: r.trace, programOutput: r.programOutput, programStderr: r.programStderr });
  } catch (e) {
    let message = e instanceof RunnerError ? e.message : `Unexpected error: ${String(e)}`;
    if (diagnostics && e instanceof RunnerError && e.diagnostics && showDiagnostics(diagnostics, e.diagnostics) > 0) message += "\n(The errors are also marked in the editor and listed in the Problems panel.)";
    log.error("trace.failed", { file, message, ms: Date.now() - t0 });
    panel.post({ type: "error", message });
  }
}
