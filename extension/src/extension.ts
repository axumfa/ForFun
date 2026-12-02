import * as vscode from "vscode";
import { visualize } from "./commands/visualize.ts";
import { Logger } from "./logger.ts";

export function activate(ctx: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel("Data Structure Visualizer");
  const log = new Logger(out);
  const diagnostics = vscode.languages.createDiagnosticCollection("dsv");     // compile errors of the last run, in the editor and the Problems panel
  ctx.subscriptions.push(out, diagnostics, vscode.commands.registerCommand("dsv.visualize", () => visualize(ctx, log, diagnostics)));
  log.info("activated", { platform: process.platform });
}
export function deactivate(): void {}
