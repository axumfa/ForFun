import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
mkdirSync("extension/dist", { recursive: true });
await build({ entryPoints: ["extension/src/extension.ts"], bundle: true, platform: "node", format: "cjs", external: ["vscode"], outfile: "extension/dist/extension.js", sourcemap: true });
await build({ entryPoints: ["webview/src/main.tsx"], bundle: true, platform: "browser", format: "iife", outfile: "extension/dist/webview.js", loader: { ".css": "css" }, jsx: "automatic", sourcemap: true, define: { "process.env.NODE_ENV": '"production"' } });
cpSync("webview/src/style.css", "extension/dist/webview.css");
cpSync("README.md", "extension/README.md");
// The example programs offered by "Open an Example Program" (extension/src/examples.ts; the package test checks that each one is packaged).
rmSync("extension/examples", { recursive: true, force: true });
for (const f of ["linked-lists/singly.cpp", "c/singly.c", "binary-trees/bst.cpp", "stacks-queues/stack_queue.cpp", "hash-tables/chained.cpp", "heaps/minheap.cpp", "graphs/bfs.cpp"]) {
  mkdirSync(dirname(`extension/examples/${f}`), { recursive: true }); cpSync(`examples/${f}`, `extension/examples/${f}`);
}   // the package page is the root README (extension/README.md is a gitignored copy)
rmSync("extension/engine", { recursive: true, force: true });      // no stale files from earlier builds
cpSync("engine", "extension/engine", { recursive: true, filter: (src) => !src.includes("__pycache__") });   // bytecode of the build machine does not belong in the package
console.log("built");
