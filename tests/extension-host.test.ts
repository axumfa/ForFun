import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { root } from "./helpers.ts";

/** A minimal fake `vscode` + a way to run the BUILT bundle (extension/dist/extension.js) against it. */
function harness(file: string, opts: { pick: (items: { label: string; name: string }[]) => unknown; input?: string }) {
  const posted: any[] = [];
  const handlers: Record<string, () => unknown> = {};
  const state = new Map<string, unknown>();
  const diagSets: { file: string; diags: any[] }[] = []; let cleared = 0;
  const doc = { fileName: file, isUntitled: false, languageId: file.endsWith(".c") ? "c" : "cpp", getText: () => fs.readFileSync(file, "utf8"), save: async () => true, uri: { toString: () => file, fsPath: file } };
  const cfgDefaults: Record<string, unknown> = { gdb: "gdb", compiler: "g++", isolateNetwork: false, runTimeoutMs: 60000 };
  const asked: { pick?: string[]; prompt?: string } = {};
  const fake = {
    window: {
      activeTextEditor: { document: doc, selection: { active: { line: 5 } } },
      visibleTextEditors: [],
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      showErrorMessage: async () => undefined,
      showQuickPick: async (items: { label: string; name: string }[]) => { asked.pick = items.map((i) => i.name); return opts.pick(items); },
      showInputBox: async (o: { value: string; prompt: string }) => { asked.prompt = o.value; return opts.input; },
      withProgress: async (_o: unknown, cb: (p: unknown, t: unknown) => Promise<unknown>) => cb({}, { onCancellationRequested() {} }),
      createWebviewPanel: () => ({
        webview: { cspSource: "csp", asWebviewUri: (u: unknown) => u, html: "", postMessage: async (m: unknown) => { posted.push(m); return true; }, onDidReceiveMessage: () => ({}) },
        reveal() {}, onDidDispose() {},
      }),
      createTextEditorDecorationType: () => ({}),
    },
    languages: { createDiagnosticCollection: () => ({ set: (u: { fsPath: string }, d: any[]) => void diagSets.push({ file: u.fsPath, diags: d }), clear: () => void cleared++, dispose() {} }) },
    workspace: { getConfiguration: () => ({ get: (k: string, d: unknown) => (k in cfgDefaults ? cfgDefaults[k] : d) }) },
    commands: { registerCommand: (id: string, fn: () => unknown) => { handlers[id] = fn; return { dispose() {} }; } },
    Uri: { joinPath: (_b: unknown, ...p: string[]) => p.join("/"), file: (f: string) => ({ fsPath: f }) },
    ViewColumn: { Beside: 2 }, ProgressLocation: { Notification: 15 }, ThemeColor: class {},
    Range: class { args: unknown[]; constructor(...a: unknown[]) { this.args = a; } },
    Diagnostic: class { source?: string; range: unknown; message: string; severity: number; constructor(r: unknown, m: string, sv: number) { this.range = r; this.message = m; this.severity = sv; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  };
  const run = async () => {
    const dist = path.join(root, "extension/dist/extension.js");
    assert.ok(fs.existsSync(dist), "run `npm run build` first");
    const req = createRequire(import.meta.url);
    const Module = req("node:module");
    const orig = Module._load;
    Module._load = function (request: string, ...rest: unknown[]) { return request === "vscode" ? fake : orig.call(this, request, ...rest); };
    try {
      delete req.cache[req.resolve(dist)];          // each run binds the bundle to its own fake vscode
      const ext = req(dist);
      const ctx = { extensionPath: path.join(root, "extension"), extensionUri: path.join(root, "extension"), subscriptions: [] as unknown[],
        workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) } };
      ext.activate(ctx);
      assert.ok(handlers["dsv.visualize"]);
      await handlers["dsv.visualize"]!();
    } finally { Module._load = orig; }
  };
  return { run, posted, asked, diagSets, cleared: () => cleared };
}

test("extension host: command → pick function → driver snippet → trace posted to the webview", async () => {
  const file = path.join(root, "examples/linked-lists/list.cpp");
  const h = harness(file, { pick: (items) => items.find((i) => i.name === "push_front"), input: "Node* h = nullptr;\nh = push_front(h, 1);\nh = push_front(h, 2);" });
  await h.run();
  const { posted, asked } = h;
  assert.ok(asked.pick!.includes("push_front") && asked.pick!.includes("main"), "function list offered");
  assert.match(asked.prompt!, /push_front\(/, "call template prefilled from the signature");
  assert.equal(posted[0].type, "loading");
  const t = posted.at(-1);
  assert.equal(t.type, "trace", JSON.stringify(t).slice(0, 300));
  assert.ok(t.sources.driver.includes("push_front(h, 2)"));
  assert.equal(t.trace.end.reason, "exited");
  assert.equal(t.trace.steps.flatMap((s: any) => s.events).filter((e: any) => e.type === "object_created").length, 2);
  assert.equal(h.diagSets.length, 0, "no diagnostics for a program that compiles"); assert.ok(h.cleared() >= 1, "old diagnostics are cleared on each run");
});

test("extension host: a compile error is shown in the panel AND as editor diagnostics on the right lines", async () => {
  const dir = fs.mkdtempSync(path.join(root, "tests", ".tmp-diag-"));
  try {
    const file = path.join(dir, "bad.cpp"); fs.writeFileSync(file, "int main() {\n  int x = \"hello\";\n  return x\n}\n");
    const h = harness(file, { pick: (items) => items.find((i) => i.name === "main") });
    await h.run();
    const err = h.posted.at(-1);
    assert.equal(err.type, "error"); assert.match(err.message, /compilation failed/); assert.match(err.message, /Problems panel/);
    assert.equal(h.diagSets.length, 1); assert.equal(h.diagSets[0]!.file, file);
    const errs = h.diagSets[0]!.diags.filter((d) => d.severity === 0);
    assert.deepEqual(errs.map((d) => d.range.args[0]), [1, 2], "0-based lines 1 and 2 = source lines 2 and 3");
    assert.match(errs[0].message, /invalid conversion/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
