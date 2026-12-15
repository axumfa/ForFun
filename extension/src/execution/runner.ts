import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseTrace, SCHEMA_VERSION, type Trace } from "../../../core/events/types.ts";

export interface RunnerConfig {
  engineDir: string;        // directory containing debugger/gdb_tracer.py and runtime/shim.cpp
  compiler: string;         // e.g. g++
  gdb: string;
  std: string;              // e.g. c++17
  extraFlags: string[];
  cCompiler?: string;       // used for .c files (default gcc)
  cStd?: string;            // default c11
  extraCFlags?: string[];
  compileTimeoutMs: number;
  runTimeoutMs: number;
  maxSteps: number;
  /** M9 sub-line stepping: false = per-line reads only; the budgets cap sub-stops per execution of a line / per run (a line over budget is read whole). Defaults 64 / 5000. */
  subSteps?: boolean; maxSubStepsPerLine?: number; maxSubStepsPerRun?: number;
  maxOutputBytes: number;
  maxMemoryMB: number;      // virtual-memory cap for the whole tracing process tree (0 = unlimited)
  isolateNetwork: boolean;  // run inside a new network namespace when the OS allows it
  /** "auto": run the traced program inside bubblewrap when it works (read-only filesystem, private /tmp, $HOME hidden, no network/IPC/PID sharing). Absent = "off". */
  sandbox?: "off" | "auto";
  /** Deepest call stack (frames of user code) before the trace ends as `depth_limit` (runaway recursion). Default 300; 0 = no limit. */
  maxDepth?: number;
  /** Command-line arguments of the traced program (argv[1..]); passed literally, no shell interpretation. No newline, carriage return or NUL (they would be extra debugger commands). */
  args?: string[];
  /** Text fed to the program's stdin. Default: empty (EOF). `stdinFile` (a path, read by the extension, not by the program) wins over `stdin`. At most 1 MiB. */
  stdin?: string; stdinFile?: string;
  /** Extra source files compiled and linked with the visualized file (multi-file projects). Names or paths relative to the file's folder; `*` and `?` allowed in the file name.
   *  When set, exactly these files are used. When empty: see `linkSiblings`. */
  extraSources?: string[];
  /** Default true. If the file alone does not link (undefined references), compile and link the other .c/.cpp files of its folder that do not define `main`. A file that links alone is built alone. */
  linkSiblings?: boolean;
  /** Optional driver: C/C++ statements run from a generated main() that includes the source (renamed main -> __dsv_user_main). */
  entry?: { setup: string };
}

/** One gcc/ld message about the user's code (shown as an editor diagnostic). `col` 0 = whole line (the linker gives no column). */
export interface CompilerDiagnostic { file: string; line: number; col: number; severity: "error" | "warning" | "note"; message: string; }

export class RunnerError extends Error {
  /** Compile/link errors: the messages located in source files (the full text stays in `message`). */
  diagnostics?: CompilerDiagnostic[];
  constructor(message: string, diagnostics?: CompilerDiagnostic[]) { super(message); if (diagnostics?.length) this.diagnostics = diagnostics; }
}

/** gcc's "file:line:col: error|warning|note|fatal error: text" and ld's "file:line:(.text+0x..): text" lines, in order. Other lines (context, carets, "In function") are skipped. */
export function parseCompilerDiagnostics(text: string): CompilerDiagnostic[] {
  const out: CompilerDiagnostic[] = [];
  for (const ln of text.split("\n")) {
    const m = /^(.+?):(\d+):(\d+): (fatal error|error|warning|note): (.*)$/.exec(ln);
    if (m) { out.push({ file: m[1]!, line: Number(m[2]), col: Number(m[3]), severity: m[4] === "fatal error" ? "error" : (m[4] as CompilerDiagnostic["severity"]), message: m[5]! }); continue; }
    const l = /^(.+?):(\d+):\([^)]*\): (.*)$/.exec(ln);
    if (l) out.push({ file: l[1]!, line: Number(l[2]), col: 0, severity: "error", message: l[3]! });
  }
  return out;
}

/** True when `unshare -r -n` works (user+network namespace). Probed once; isolation is best-effort, not a sandbox. */
const NETNS_OK = (() => { try { return spawnSync("unshare", ["-r", "-n", "true"], { stdio: "ignore" }).status === 0; } catch { return false; } })();
export const networkIsolationAvailable = NETNS_OK;

/** True when bubblewrap can create the namespaces we need (probed once, with the same flags as the real run). */
const BWRAP_OK = (() => { try { return spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { stdio: "ignore" }).status === 0; } catch { return false; } })();
export const sandboxAvailable = BWRAP_OK;

/**
 * bwrap prefix for the traced program. Everything is read-only except `work`; /tmp is private; $HOME is an empty tmpfs except the directories the run must read
 * (`allowRead`: the engine and the source). Not a security boundary against kernel bugs, but a program can no longer write outside `work`, read dotfiles/keys in $HOME, or use the network.
 */
export function bwrapArgs(work: string, allowRead: string[]): string[] {
  const home = process.env.HOME, a = ["bwrap", "--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  if (home && home !== "/" && fs.existsSync(home)) a.push("--tmpfs", home);
  for (const d of new Set(allowRead)) if (fs.existsSync(d) && !work.startsWith(d + path.sep)) a.push("--ro-bind", d, d);
  a.push("--bind", work, work, "--chdir", work);
  return a;
}

/** The tracer's last startup phase (`dsv-phase:` lines on gdb's stderr) and the end of gdb's other output: where a run that never reached its first step got stuck. */
export function startupReport(stderr: string): string {
  const phases = [...stderr.matchAll(/^dsv-phase: (.*)$/gm)].map((m) => m[1]!.trim());
  const rest = stderr.replace(/^dsv-phase: .*\n?/gm, "").trim();
  return ` (${phases.length ? `last tracer phase: ${phases.at(-1)}` : "the tracer never started"})` + (rest ? `; debugger output:\n${rest.slice(-1500)}` : "");
}
interface Exec { code: number | null; stdout: string; stderr: string; timedOut: boolean; }

/** Run a command in its own process group with a wall-clock timeout and a bounded output buffer. */
function exec(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxBytes: number;
  cpuSeconds?: number; memoryMB?: number; isolateNetwork?: boolean; wrap?: string[]; signal?: AbortSignal }): Promise<Exec> {
  return new Promise((resolve, reject) => {
    // `ulimit -t` bounds CPU time of the whole tree; "$@" keeps args out of shell parsing.
    const lim = [`ulimit -t ${opts.cpuSeconds ?? 600}`, ...(opts.memoryMB ? [`ulimit -v ${opts.memoryMB * 1024}`] : [])].join("; ");
    const sh = `${lim}; exec "$@"`;
    const pre = opts.wrap ?? (opts.isolateNetwork && NETNS_OK ? ["unshare", "-r", "-n"] : []);
    const child = spawn("sh", ["-c", sh, "sh", ...pre, cmd, ...args], { cwd: opts.cwd, env: opts.env ?? process.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const cap = (s: string, d: Buffer) => (s.length < opts.maxBytes ? s + d.toString("utf8") : s);
    child.stdout.on("data", (d: Buffer) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d: Buffer) => { stderr = cap(stderr, d); });
    const killGroup = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
    let cancelled = false;
    const onAbort = () => { cancelled = true; killGroup(); };
    if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, opts.timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(new RunnerError(`cannot start '${cmd}': ${e.message}`)); });
    child.on("close", (code) => { clearTimeout(timer); killGroup(); opts.signal?.removeEventListener("abort", onAbort); if (cancelled) reject(new RunnerError("cancelled")); else resolve({ code, stdout, stderr, timedOut }); });
  });
}

export interface RunResult { trace: Trace; programOutput: string; /** What the program wrote to stderr (apart from stdout). */ programStderr: string; log: string; traceBytes: number; sandbox: "bwrap" | "netns" | "none"; sources: Record<string, string>; /** Base names of the extra files compiled and linked (multi-file projects); [] for a single file. */ linkedFiles: string[]; }

/** C for `.c`; everything else (.cpp .cc .cxx .C, and anything unknown) is C++. The comparison is case-sensitive: `.C` is C++. */
export type Lang = "c" | "c++";
export const languageOf = (file: string): Lang => (path.extname(file) === ".c" ? "c" : "c++");

const SOURCE_EXT = new Set([".c", ".cc", ".cpp", ".cxx", ".C"]);
const MAX_SIBLINGS = 50;
/** Source text with comments and string/char literals blanked, so that `// int main(` or "main(" are not mistaken for a definition. */
const codeOnly = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ").replace(/"(?:\\.|[^"\\\n])*"/g, '""').replace(/'(?:\\.|[^'\\\n])*'/g, "''");
const definesMain = (file: string): boolean => { try { return /\bmain\s*\(/.test(codeOnly(fs.readFileSync(file, "utf8"))); } catch { return true; } };   // unreadable: do not link it

/** The other .c/.cc/.cpp/.cxx files in the folder of `sourceFile` that do not define `main` (hidden files and the file itself excluded), sorted by name, at most 50. */
export function discoverSiblings(sourceFile: string): string[] {
  const dir = path.dirname(sourceFile), self = path.resolve(sourceFile);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => !n.startsWith(".") && SOURCE_EXT.has(path.extname(n))).sort().map((n) => path.join(dir, n))
    .filter((f) => path.resolve(f) !== self && fs.statSync(f).isFile() && !definesMain(f)).slice(0, MAX_SIBLINGS);
}

/** `dsv.sources` entries -> absolute files: relative to the folder of `sourceFile`, `*`/`?` allowed in the file name, the file itself skipped, no duplicates. A pattern that matches nothing is an error. */
export function resolveExtraSources(sourceFile: string, patterns: string[]): string[] {
  const dir = path.dirname(sourceFile), self = path.resolve(sourceFile), out: string[] = [];
  for (const pat of patterns) {
    const full = path.isAbsolute(pat) ? pat : path.join(dir, pat), name = path.basename(full);
    let found: string[];
    if (/[*?]/.test(name)) {
      const re = new RegExp("^" + name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
      try { found = fs.readdirSync(path.dirname(full)).filter((n) => re.test(n) && !n.startsWith(".")).sort().map((n) => path.join(path.dirname(full), n)); } catch { found = []; }
      if (!found.length) throw new RunnerError(`dsv.sources: no file matches '${pat}' (relative to ${dir}).`);
    } else {
      if (!fs.existsSync(full)) throw new RunnerError(`dsv.sources: cannot find '${pat}' (looked for ${full}).`);
      found = [full];
    }
    for (const f of found) if (path.resolve(f) !== self && !out.includes(f)) out.push(f);
  }
  return out;
}

const SOURCES_HINT = `Other .c/.cpp files in the folder (without main) are linked automatically when the file does not link alone; to choose the files yourself, list them in the setting "dsv.sources" (names relative to this file's folder, '*' allowed).`;
const MAIN_TWICE_HINT = `More than one of the compiled files defines main. Automatic mode skips files that define main; if you listed files in "dsv.sources", remove the one that defines main.`;

/** Build the driver translation unit. The user's file is #included (so debug info keeps its real path). C needs `main(void)`. */
export function makeDriver(sourceFile: string, setup: string, lang: Lang = "c++"): string {
  return [`#define main __dsv_user_main`, `#include ${JSON.stringify(sourceFile)}`, `#undef main`,
    lang === "c" ? `int main(void) {` : `int main() {`, ...setup.split("\n").map((l) => "  " + l), `  return 0;`, `}`, ``].join("\n");
}

/** Message for a platform the GDB + LD_PRELOAD backend cannot run on. Windows users are pointed at the WSL remote, where the extension host is Linux. */
export function unsupportedPlatformMessage(platform: string): string {
  const base = `unsupported platform '${platform}': the GDB + LD_PRELOAD backend runs on Linux only (an LLDB backend is planned).`;
  return platform === "win32" ? `${base} On Windows, use VS Code's WSL remote (Remote - WSL): open your folder in WSL and install this extension there (WSL 2 with g++ and gdb installed in the Linux distribution).` : base;
}

/** Fail early, naming the missing tool, instead of "compilation failed: sh: exec: g++: not found". Only a command that cannot be started at all counts as missing. */
function requireTool(cmd: string, role: string, setting: string, pkgs: { apt: string; dnf: string }): void {
  const err = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 15000 }).error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ENOENT") throw new RunnerError(`${role} '${cmd}' was not found. Install it (Debian/Ubuntu/WSL: sudo apt install ${pkgs.apt}; Fedora: sudo dnf install ${pkgs.dnf}) or set "${setting}" to its full path.`);
}

/** One line of the setup report ("Data Structure Visualizer: Check Setup"). `ok` false = something a student must fix; `fix` says how. */
export interface SetupItem { name: string; ok: boolean; detail: string; fix?: string; }
const installHint = (apt: string, dnf: string) => `Install it: sudo apt install ${apt} (Debian/Ubuntu/WSL) or sudo dnf install ${dnf} (Fedora).`;
function firstLine(cmd: string, args: string[]): { found: boolean; line: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { found: false, line: "" };
  return { found: true, line: ((r.stdout || r.stderr || "").split("\n").find((l) => l.trim()) ?? "").trim() };
}

/** What a student's machine has for dsv: platform (WSL detected), compilers, gdb, gdb's Python (sub-line stepping needs >= 3.10), the sandbox. Runs each tool once. */
export function checkSetup(cfg: Pick<RunnerConfig, "compiler" | "cCompiler" | "gdb">): SetupItem[] {
  const out: SetupItem[] = [];
  let wsl = false;
  try { wsl = /microsoft/i.test(fs.readFileSync("/proc/version", "utf8")); } catch { /* not Linux */ }
  out.push(process.platform === "linux" ? { name: "Platform", ok: true, detail: wsl ? "Linux (WSL)" : "Linux" } : { name: "Platform", ok: false, detail: process.platform, fix: unsupportedPlatformMessage(process.platform) });
  const tool = (name: string, cmd: string, setting: string, apt: string, dnf: string, note = "") => {
    const v = firstLine(cmd, ["--version"]);
    out.push(v.found ? { name, ok: true, detail: `${cmd}: ${v.line}` } : { name, ok: false, detail: `'${cmd}' not found${note}`, fix: `${installHint(apt, dnf)} Or set "${setting}" to its full path.` });
    return v.found;
  };
  tool("C++ compiler", cfg.compiler, "dsv.compiler", "g++", "gcc-c++");
  tool("C compiler", cfg.cCompiler ?? "gcc", "dsv.cCompiler", "gcc", "gcc", " (needed for .c files)");
  if (tool("GDB", cfg.gdb, "dsv.gdb", "gdb", "gdb")) {
    const py = firstLine(cfg.gdb, ["-q", "-batch", "-nx", "-ex", "python import sys; print('%d.%d.%d' % sys.version_info[:3])"]).line;
    const m = /^(\d+)\.(\d+)\.\d+$/.exec(py);
    if (!m) out.push({ name: "GDB Python", ok: false, detail: "gdb has no working Python support", fix: "Install your distribution's gdb package (it includes Python)." });
    else out.push({ name: "GDB Python", ok: true, detail: py + (Number(m[1]) === 3 && Number(m[2]) < 10 ? " (sub-line stepping needs Python 3.10+: lines with several statements are shown as one step)" : "") });
  } else out.push({ name: "GDB Python", ok: false, detail: "not checked: GDB was not found" });
  out.push({ name: "Sandbox", ok: true, detail: BWRAP_OK ? "bubblewrap works: your program runs isolated (no network, read-only files)" : "bubblewrap is not available: your program runs with network isolation only",
    ...(BWRAP_OK ? {} : { fix: "Optional: sudo apt install bubblewrap" }) });
  return out;
}

const MAX_STDIN_BYTES = 1 << 20;
const MAX_SHOWN_FILES = 50;

/** Absolute path of a trace file key (schema v6): "main" = the visualized file, "driver" = none (generated), else a path relative to its folder; undefined if it would leave that folder. */
export function userFilePath(sourceFile: string, key: string): string | undefined {
  if (key === "main") return sourceFile;
  if (key === "driver") return undefined;
  const dir = path.resolve(path.dirname(sourceFile)), f = path.resolve(dir, key);
  return f.startsWith(dir + path.sep) ? f : undefined;
}

/** libstdc++'s report of an uncaught exception on stderr ("terminate called after throwing an instance of 'T'" then "  what():  msg"), or undefined. */
export function uncaughtException(stderr: string): { type: string; what?: string } | undefined {
  const m = /terminate called after throwing an instance of '([^'\n]+)'(?:\n\s*what\(\):\s{0,2}(.*))?/.exec(stderr);
  return m ? { type: m[1]!, ...(m[2] !== undefined ? { what: m[2] } : {}) } : undefined;
}

/** A `dsv.stdinFile` that is relative is taken relative to the folder of the file being visualized; blank means none. */
export const resolveStdinFile = (p: string, sourceFile: string): string | undefined => (p.trim() ? (path.isAbsolute(p) ? p : path.join(path.dirname(sourceFile), p)) : undefined);

/** The program's stdin text and a checked argv. Throws RunnerError for what we refuse: control characters in args, an unreadable stdin file, a stdin over 1 MiB. */
function programInput(cfg: RunnerConfig): { args: string[]; stdin: string } {
  const args = cfg.args ?? [];
  args.forEach((a, i) => { if (/[\n\r\0]/.test(a)) throw new RunnerError(`argument ${i + 1} of dsv.args contains a control character (newline, carriage return or NUL), which is not allowed.`); });
  let stdin = cfg.stdin ?? "";
  if (cfg.stdinFile) { try { stdin = fs.readFileSync(cfg.stdinFile, "utf8"); } catch (e) { throw new RunnerError(`cannot read the stdin file '${cfg.stdinFile}': ${(e as Error).message}`); } }
  if (Buffer.byteLength(stdin) > MAX_STDIN_BYTES) throw new RunnerError(`the stdin is larger than ${MAX_STDIN_BYTES} bytes.`);
  return { args, stdin };
}

export async function runTrace(sourceFile: string, cfg: RunnerConfig, workRoot = os.tmpdir(), signal?: AbortSignal): Promise<RunResult> {
  if (process.platform !== "linux") {
    throw new RunnerError(unsupportedPlatformMessage(process.platform));
  }
  if (!fs.existsSync(sourceFile)) throw new RunnerError(`source file not found: ${sourceFile}`);
  const isC = languageOf(sourceFile) === "c";
  if (isC) requireTool(cfg.cCompiler ?? "gcc", "C compiler", "dsv.cCompiler", { apt: "gcc", dnf: "gcc" });
  requireTool(cfg.compiler, "C++ compiler", "dsv.compiler", { apt: "g++", dnf: "gcc-c++" });   // also builds the allocation shim, so C needs it too
  requireTool(cfg.gdb, "GDB", "dsv.gdb", { apt: "gdb", dnf: "gdb" });
  const input = programInput(cfg);
  const explicit = cfg.extraSources?.length ? resolveExtraSources(sourceFile, cfg.extraSources) : null;
  const work = fs.mkdtempSync(path.join(workRoot, "dsv-"));
  const prog = path.join(work, "prog"), shim = path.join(work, "libshim.so");
  const lim = { cwd: work, maxBytes: cfg.maxOutputBytes, memoryMB: cfg.maxMemoryMB || undefined, signal };
  try {
    const lang = languageOf(sourceFile);
    let unit = sourceFile, driverPath: string | undefined, driverText: string | undefined;
    if (cfg.entry) {
      driverPath = path.join(work, lang === "c" ? "dsv_driver.c" : "dsv_driver.cpp");
      driverText = makeDriver(sourceFile, cfg.entry.setup, lang);
      fs.writeFileSync(driverPath, driverText);
      unit = driverPath;
    }
    // Forced -O0 -g -fno-inline: tracing needs faithful line/variable info. User flags come first so ours win.
    const flagsFor = (l: Lang) => (l === "c" ? [`-std=${cfg.cStd ?? "c11"}`, ...(cfg.extraCFlags ?? [])] : [`-std=${cfg.std}`, ...cfg.extraFlags]);
    const ccFor = (l: Lang) => (l === "c" ? (cfg.cCompiler ?? "gcc") : cfg.compiler);
    const forced = ["-O0", "-g", "-fno-inline"], ctl = { ...lim, timeoutMs: cfg.compileTimeoutMs };
    let linkedFiles: string[] = [];
    /** Several translation units: each is compiled with its own language's compiler, then linked (with the C++ compiler when any unit is C++). */
    const buildMulti = async (extras: string[]) => {
      const units = [unit, ...extras], objs: string[] = [];
      for (const [i, f] of units.entries()) {
        const l = languageOf(f), o = path.join(work, `obj${i}.o`), r = await exec(ccFor(l), [...flagsFor(l), ...forced, "-c", "-o", o, f], ctl);
        if (r.timedOut) throw new RunnerError(`compilation of ${path.basename(f)} timed out`);
        if (r.code !== 0) throw new RunnerError(`compilation failed:\n${r.stderr}`, parseCompilerDiagnostics(r.stderr));
        objs.push(o);
      }
      const anyCpp = units.some((f) => languageOf(f) !== "c");
      const r = await exec(anyCpp ? cfg.compiler : (cfg.cCompiler ?? "gcc"), [...(anyCpp ? [`-std=${cfg.std}`] : []), "-o", prog, ...objs, ...(anyCpp ? [] : ["-lm"])], ctl);
      if (r.timedOut) throw new RunnerError("linking timed out");
      if (r.code !== 0) throw new RunnerError(`compilation failed:\n${r.stderr}` + (/multiple definition of .main./.test(r.stderr) ? `\n${MAIN_TWICE_HINT}` : ""), parseCompilerDiagnostics(r.stderr));
      linkedFiles = extras.map((f) => path.basename(f));
    };
    if (explicit) await buildMulti(explicit);
    else {
      const c1 = await exec(ccFor(lang), [...flagsFor(lang), ...forced, "-o", prog, unit, ...(lang === "c" ? ["-lm"] : [])], ctl);
      if (c1.timedOut) throw new RunnerError("compilation timed out");
      if (c1.code !== 0) {
        const undef = /undefined reference to|undefined symbol/.test(c1.stderr);
        const sibs = undef && cfg.linkSiblings !== false ? discoverSiblings(sourceFile) : [];
        if (sibs.length) await buildMulti(sibs);
        else throw new RunnerError(`compilation failed:\n${c1.stderr}` + (undef ? `\n${SOURCES_HINT}` : ""), parseCompilerDiagnostics(c1.stderr));
      }
    }
    const c2 = await exec(cfg.compiler, ["-std=c++17", "-O1", "-shared", "-fPIC", "-o", shim, path.join(cfg.engineDir, "runtime", "shim.cpp")],
      { ...lim, timeoutMs: cfg.compileTimeoutMs });
    if (c2.code !== 0) throw new RunnerError(`engine shim build failed:\n${c2.stderr}`);

    const traceOut = path.join(work, "trace.jsonl"), progOut = path.join(work, "program_out.txt"), progErr = path.join(work, "program_err.txt");
    const stdinPath = path.join(work, "stdin.txt");
    fs.writeFileSync(stdinPath, input.stdin);
    const env: NodeJS.ProcessEnv = { ...process.env, DSV_SRC: sourceFile, DSV_USER_DIR: path.dirname(sourceFile), DSV_STDIN: stdinPath, DSV_ARGS: JSON.stringify(input.args), DSV_OUT: traceOut, DSV_ALLOC_LOG: path.join(work, "alloc.log"),
      DSV_SHIM: shim, DSV_PROG_OUT: progOut, DSV_PROG_ERR: progErr, DSV_MAX_STEPS: String(cfg.maxSteps), DSV_MAX_DEPTH: String(cfg.maxDepth ?? 300),
      DSV_TRACER_DIR: path.join(cfg.engineDir, "debugger"), DSV_SUBSTEP: cfg.subSteps === false ? "0" : "1",
      DSV_SUBSTEP_LINE: String(cfg.maxSubStepsPerLine ?? 64), DSV_SUBSTEP_RUN: String(cfg.maxSubStepsPerRun ?? 5000) };
    if (driverPath) env.DSV_DRIVER = driverPath;
    const boxed = cfg.sandbox === "auto" && BWRAP_OK;
    const wrap = boxed ? bwrapArgs(work, [cfg.engineDir, path.dirname(sourceFile), sourceFile]) : undefined;
    const r = await exec(cfg.gdb, ["-q", "-batch", "-x", path.join(cfg.engineDir, "debugger", "gdb_tracer.py"), "--args", prog],
      { ...lim, env, timeoutMs: cfg.runTimeoutMs, cpuSeconds: Math.ceil(cfg.runTimeoutMs / 1000) + 5, isolateNetwork: cfg.isolateNetwork, wrap });
    const raw = fs.existsSync(traceOut) ? fs.readFileSync(traceOut, "utf8") : "";
    if (!raw) {
      if (r.timedOut) throw new RunnerError(`execution timed out after ${cfg.runTimeoutMs} ms before the first step${startupReport(r.stderr)}`);
      throw new RunnerError(`debugger produced no trace (exit ${String(r.code)}):\n${r.stderr || r.stdout}`);
    }
    const trace = parseTrace(raw);
    if (!trace.end) {
      if (r.timedOut) trace.end = { kind: "end", schema: SCHEMA_VERSION, reason: "timeout", exitCode: null, message: `wall-clock limit of ${cfg.runTimeoutMs} ms reached; showing the partial trace` };
      else throw new RunnerError(`trace is incomplete (no end record); the debugger likely crashed:\n${r.stderr.slice(-2000)}`);
    }
    const programOutput = fs.existsSync(progOut) ? fs.readFileSync(progOut, "utf8").slice(0, cfg.maxOutputBytes) : "";
    const programStderr = fs.existsSync(progErr) ? fs.readFileSync(progErr, "utf8").slice(0, cfg.maxOutputBytes) : "";
    const ex = trace.end?.reason === "crashed" && trace.end.signal === "SIGABRT" ? uncaughtException(programStderr) : undefined;
    if (ex && trace.end) { trace.end.exception = ex; trace.end.message = `uncaught exception ${ex.type}${ex.what !== undefined ? `: ${ex.what}` : ""}`; }
    const sources: Record<string, string> = { main: fs.readFileSync(sourceFile, "utf8") };
    if (driverText) sources.driver = driverText;
    // Other user files the trace stepped through (schema v6 keys are paths relative to the visualized file's folder): ship their text for the source view.
    for (const k of [...new Set(trace.steps.map((st) => st.file))].filter((k) => k !== "main" && k !== "driver").slice(0, MAX_SHOWN_FILES)) {
      const f = userFilePath(sourceFile, k);
      if (!f) continue;
      try { const t = fs.readFileSync(f, "utf8"); if (Buffer.byteLength(t) <= MAX_STDIN_BYTES) sources[k] = t; } catch { /* deleted meanwhile: shown without text */ }
    }
    return { trace, programOutput, programStderr, log: r.stderr, traceBytes: raw.length, linkedFiles, sandbox: boxed ? "bwrap" : cfg.isolateNetwork && NETNS_OK ? "netns" : "none", sources };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
