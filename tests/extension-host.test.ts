import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { root } from "./helpers.ts";

const storages: string[] = [];
test.after(() => { for (const d of storages) fs.rmSync(d, { recursive: true, force: true }); });

/** A minimal fake `vscode` + a way to run the BUILT bundle (extension/dist/extension.js) against it. */
function harness(file: string, opts: { pick: (items: { label: string; name: string }[]) => unknown; input?: string }) {
  const posted: any[] = [];
  const handlers: Record<string, () => unknown> = {};
  const state = new Map<string, unknown>();
  const diagSets: { file: string; diags: any[] }[] = []; let cleared = 0;
  const opened: string[] = [], messages: string[] = [], executed: string[] = [], outLines: string[] = [];
  const storage = fs.mkdtempSync(path.join(root, "tests", ".tmp-storage-")); storages.push(storage);
  const doc = { fileName: file, isUntitled: false, languageId: file.endsWith(".c") ? "c" : "cpp", getText: () => fs.readFileSync(file, "utf8"), save: async () => true, uri: { toString: () => file, fsPath: file } };
  const cfgDefaults: Record<string, unknown> = { gdb: "gdb", compiler: "g++", isolateNetwork: false, runTimeoutMs: 60000 };
  const asked: { pick?: string[]; prompt?: string } = {};
  const fake = {
    window: {
      activeTextEditor: { document: doc, selection: { active: { line: 5 } } },
      visibleTextEditors: [],
      createOutputChannel: () => ({ appendLine: (l: string) => void outLines.push(l), show() {}, dispose() {} }),
      showTextDocument: async (u: { fsPath: string }) => void opened.push(u.fsPath),
      showInformationMessage: async (m: string) => { messages.push(m); return undefined; },
      showWarningMessage: async (m: string) => { messages.push(m); return undefined; },
      showErrorMessage: async () => undefined,
      showQuickPick: async (items: { label: string; name: string }[]) => { asked.pick = items.map((i) => i.name ?? i.label); return opts.pick(items); },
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
    commands: { registerCommand: (id: string, fn: () => unknown) => { handlers[id] = fn; return { dispose() {} }; }, executeCommand: async (id: string) => void executed.push(id) },
    Uri: { joinPath: (_b: unknown, ...p: string[]) => p.join("/"), file: (f: string) => ({ fsPath: f }) },
    ViewColumn: { Beside: 2 }, ProgressLocation: { Notification: 15 }, ThemeColor: class {},
    Range: class { args: unknown[]; constructor(...a: unknown[]) { this.args = a; } },
    Diagnostic: class { source?: string; range: unknown; message: string; severity: number; constructor(r: unknown, m: string, sv: number) { this.range = r; this.message = m; this.severity = sv; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  };
  const run = async (command = "dsv.visualize") => {
    const dist = path.join(root, "extension/dist/extension.js");
    assert.ok(fs.existsSync(dist), "run `npm run build` first");
    const req = createRequire(import.meta.url);
    const Module = req("node:module");
    const orig = Module._load;
    Module._load = function (request: string, ...rest: unknown[]) { return request === "vscode" ? fake : orig.call(this, request, ...rest); };
    try {
      delete req.cache[req.resolve(dist)];          // each run binds the bundle to its own fake vscode
      const ext = req(dist);
      const ctx = { extensionPath: path.join(root, "extension"), extensionUri: path.join(root, "extension"), subscriptions: [] as unknown[], globalStorageUri: { fsPath: storage },
        workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) } };
      ext.activate(ctx);
      for (const c of ["dsv.visualize", "dsv.openExample", "dsv.checkSetup"]) assert.ok(handlers[c], `${c} registered`);
      await handlers[command]!();
    } finally { Module._load = orig; }
  };
  return { run, posted, asked, diagSets, cleared: () => cleared, opened, messages, executed, outLines, storage, cleanup: () => fs.rmSync(storage, { recursive: true, force: true }) };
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

test("extension host: 'Open an Example Program' copies the picked example to storage (keeping an edited copy) and opens it", async () => {
  const h = harness(path.join(root, "examples/linked-lists/singly.cpp"), { pick: (items: any[]) => items.find((i) => i.description === "bst.cpp") });
  try {
    await h.run("dsv.openExample");
    const dest = path.join(h.storage, "examples", "binary-trees", "bst.cpp");
    assert.deepEqual(h.opened, [dest]);
    assert.equal(fs.readFileSync(dest, "utf8"), fs.readFileSync(path.join(root, "examples/binary-trees/bst.cpp"), "utf8"));
    assert.ok(h.asked.pick!.length >= 7, "every example offered");
    fs.writeFileSync(dest, "// my edits\n");
    await h.run("dsv.openExample");
    assert.equal(fs.readFileSync(dest, "utf8"), "// my edits\n", "an edited copy is not overwritten");
    assert.match(h.messages[0] ?? "", /Visualize Code/);
  } finally { h.cleanup(); }
});

test("extension host: 'Check Setup' writes one line per check and says the machine is ready", async () => {
  const h = harness(path.join(root, "examples/linked-lists/singly.cpp"), { pick: () => undefined });
  try {
    await h.run("dsv.checkSetup");
    for (const name of ["Platform", "C++ compiler", "C compiler", "GDB", "GDB Python", "Sandbox"]) assert.ok(h.outLines.some((l) => l.includes(`${name}:`)), name);
    assert.match(h.messages[0] ?? "", /ready/);
  } finally { h.cleanup(); }
});
