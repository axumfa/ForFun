import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { checkSetup } from "../execution/runner.ts";
import { EXAMPLES } from "../examples.ts";
import type { Logger } from "../logger.ts";

/** "Check Setup": what this machine has for dsv, in the output channel; a summary message says whether anything must be fixed. */
export async function checkSetupCommand(out: vscode.OutputChannel, log: Logger): Promise<void> {
  const c = vscode.workspace.getConfiguration("dsv");
  const items = checkSetup({ compiler: c.get("compiler", "g++"), cCompiler: c.get("cCompiler", "gcc"), gdb: c.get("gdb", "gdb") });
  out.appendLine("Data Structure Visualizer: setup check");
  for (const i of items) out.appendLine(`  ${i.ok ? "✓" : "✗"} ${i.name}: ${i.detail}${i.fix ? `\n      → ${i.fix}` : ""}`);
  log.info("setup.check", { problems: items.filter((i) => !i.ok).map((i) => i.name) });
  const bad = items.filter((i) => !i.ok);
  const pick = bad.length
    ? await vscode.window.showWarningMessage(`Data Structure Visualizer: ${bad.length} problem${bad.length > 1 ? "s" : ""} — ${bad[0]!.name}: ${bad[0]!.detail}. ${bad[0]!.fix ?? ""}`, "Show details")
    : await vscode.window.showInformationMessage(`Data Structure Visualizer is ready: ${items.filter((i) => i.name !== "Platform" && i.name !== "Sandbox").map((i) => i.detail.split(":")[0]).join(", ")} found.`, "Show details");
  if (pick === "Show details") out.show(true);
}

/** "Open an Example Program": copies a packaged example to the extension's storage (once; a copy you edited is kept) and opens it, ready to visualize. */
export async function openExampleCommand(ctx: vscode.ExtensionContext): Promise<void> {
  const pick = await vscode.window.showQuickPick(EXAMPLES.map((e) => ({ label: e.title, detail: e.detail, description: path.basename(e.file), file: e.file })),
    { title: "Open an example program", placeHolder: "Each one prints the structure it builds; visualize it to watch it being built" });
  if (!pick) return;
  const src = path.join(ctx.extensionPath, "examples", pick.file), dest = path.join(ctx.globalStorageUri.fsPath, "examples", pick.file);
  if (!fs.existsSync(dest)) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest); }
  await vscode.window.showTextDocument(vscode.Uri.file(dest));
  const go = await vscode.window.showInformationMessage(`${pick.label}: right-click in the editor and choose "Visualize Code" (or press the button).`, "Visualize now");
  if (go === "Visualize now") await vscode.commands.executeCommand("dsv.visualize");
}
