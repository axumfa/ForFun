/** Example programs shipped in the package (copied by scripts/build.mjs from examples/ to extension/examples/). No `vscode` import: the package test reads it. */
export interface Example { file: string; title: string; detail: string; }
export const EXAMPLES: readonly Example[] = [
  { file: "linked-lists/singly.cpp", title: "Singly linked list (C++)", detail: "push_front, push_back, remove: watch the next pointers change" },
  { file: "c/singly.c", title: "Singly linked list (C)", detail: "the same with malloc/free" },
  { file: "binary-trees/bst.cpp", title: "Binary search tree", detail: "inserts and an in-order walk" },
  { file: "stacks-queues/stack_queue.cpp", title: "Stack and queue", detail: "array- and list-based" },
  { file: "hash-tables/chained.cpp", title: "Hash table with chaining", detail: "buckets of linked lists" },
  { file: "heaps/minheap.cpp", title: "Binary min-heap", detail: "sift-up and sift-down in an array" },
  { file: "graphs/bfs.cpp", title: "Graph + breadth-first search", detail: "adjacency lists and a queue" },
];
