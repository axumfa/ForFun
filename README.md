[![CI](https://github.com/axumfa/ForFun/actions/workflows/ci.yml/badge.svg)](https://github.com/axumfa/ForFun/actions/workflows/ci.yml)

# Data Structure Visualizer

Visualize **your own C and C++ implementations** of data structures from their *real execution*. The program is compiled with
`-O0 -g`, run under GDB in a separate process, and every line is recorded: variables, heap allocations, pointer values.
The UI only draws relationships that were observed in memory; it never guesses or replays canned animations.

## Install
Linux, or Windows through VS Code's **WSL remote** (WSL 2): the extension runs where your code and compilers are, so on Windows open your folder in WSL (Remote - WSL) and install the extension *in WSL*. macOS is not supported.
1. In Linux/WSL install the tools: `sudo apt install g++ gdb` (Debian/Ubuntu; Fedora: `sudo dnf install gcc-c++ gdb`). `gcc` is needed only for `.c` files.
2. Install the extension: `code --install-extension dsv.vsix` (or Extensions view → "..." → Install from VSIX). If a tool is missing, Visualize Code tells you which one and how to install it.
3. Run **Data Structure Visualizer: Check Setup** (Command Palette): it lists what was found (compilers, gdb and its Python, WSL, the sandbox) and how to install what is missing. **Data Structure Visualizer: Open an Example Program** opens one of seven small programs to try it on, and the *Get started* walkthrough (Help → Welcome) goes through all of this.

(Tested on Linux only so far; the WSL path is not yet verified on a real Windows machine.)

## Use
1. Open a `.c` or `.cpp` file, right-click → **Visualize Code** (or run the command from the palette).
2. Pick `main`, a function, or a class. For a function/class, enter the statements to run, e.g.
   `Node* h = nullptr; h = push(h, 3); h = push(h, 4); remove(h, 3);` (C: `Node* h = NULL; ...`; a plain `struct Node` is offered as `struct Node obj = {0};`) (a generated `main()` includes your file; yours is not run).
3. Big structures (more than 40 nodes) are drawn folded around what your variables point at and what just changed: 'Show all' draws everything, and every drawing has a zoom (− / 100% / + / Fit).
4. Use Play / Pause / Prev / Next / Reset / speed / timeline (keys: ← → Space Home End, PgUp/PgDn = ±10 steps, [ ] = previous/next step that changed the heap). Click a node to inspect it.

## Recognised structures
Arrays, vectors, singly/doubly linked lists, stacks, queues (list- or array-based), binary trees/BST/AVL/red-black (colour from an enum or
bool field), binary heaps (array/vector named like a heap), hash tables with chaining, graphs (adjacency list/matrix or node with a neighbour
vector, `std::vector<T*>` cells click through to their nodes), tries, STL containers (`map set multimap multiset list deque unordered_*` — a logical view and an internal view: red-black tree, list nodes, bucket chains, deque chunks), smart pointers (`unique_ptr`/`shared_ptr`/`weak_ptr`/`make_shared` are followed like raw pointers), and a generic pointer-graph fallback. Each scene shows a **confidence** and the reason for the classification
(hover). Edges are always observed pointer values; classification is a heuristic.

## What a run covers today
**Several source files**: a program split over `.c`/`.cpp` files works. Visualize the file that has `main`; if it does not link on its own, the other `.c`/`.cpp` files in its folder that do not define `main` are compiled and linked with it (a file that links alone is built alone). To choose the files yourself, list them in `dsv.sources` (names relative to the file's folder, `*` allowed); `dsv.linkSiblings: false` turns the automatic mode off. Makefiles and CMake are not used (your own compile flags go in `dsv.extraCompilerFlags` / `dsv.extraCFlags`).
**What you see stepped**: your code in every file of that folder (and its subfolders): the file you opened, the other `.c`/`.cpp` files and your own headers. Library and system code (`std::vector`, `printf`) runs without being stepped.
**Input**: give the program input with `dsv.stdin` (text, e.g. `"3\n10 20 30\n"`) or `dsv.stdinFile` (a file; relative to the visualized file's folder), and command-line arguments with `dsv.args` (one array item per argument); by default stdin is empty and there are no arguments.

## Requirements and settings
Linux, `g++` (also builds the allocation shim), `gcc` for C files, `gdb` with Python support. The language comes from the file extension
(`.c` = C; `.cpp .cc .cxx .C` = C++). Heap blocks from `malloc/calloc/realloc/free` and `new/delete` are tracked. Settings under `dsv.*`: compiler, cCompiler,
gdb, cppStandard, cStd (default `c11`), extraCompilerFlags, extraCFlags, sources, linkSiblings, args, stdin, stdinFile, maxDepth, timeouts, maxSteps, maxMemoryMB, isolateNetwork, sandbox (`auto`: run the program under bubblewrap when installed: read-only filesystem, no network, `$HOME` hidden). See `docs/limitations.md` for what is *not* supported (important before relying on it).

## Develop
`npm install && npm run build && npm test` — F5 on `extension/` runs it in an Extension Development Host. `npm run trace -- examples/binary-trees/bst.cpp last` traces a file and prints the scenes without VS Code. Architecture: `docs/architecture.md`.
