/* A directed graph as an array of edge lists (each list a chain of malloc'd nodes). */
#include <stdio.h>
#include <stdlib.h>

typedef struct Edge { int to; struct Edge *next; } Edge;
typedef struct { int n; Edge **adj; } Graph;

Graph *make_graph(int n) {
  Graph *g = malloc(sizeof *g);
  g->n = n;
  g->adj = calloc(n, sizeof(Edge *));
  return g;
}

void add_edge(Graph *g, int u, int v) {
  Edge *e = malloc(sizeof *e);
  e->to = v;
  e->next = g->adj[u];
  g->adj[u] = e;
}

int main(void) {
  Graph *g = make_graph(5);
  add_edge(g, 0, 1);
  add_edge(g, 0, 2);
  add_edge(g, 1, 3);
  add_edge(g, 2, 4);
  add_edge(g, 3, 4);
  for (int i = 0; i < g->n; i++) {
    for (Edge *e = g->adj[i]; e; e = e->next) printf("%d>%d ", i, e->to);
  }
  printf("\n");
  return 0;
}
