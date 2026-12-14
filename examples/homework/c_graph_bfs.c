#include <stdio.h>
#include <stdlib.h>
#define V 5
typedef struct Edge { int to; struct Edge* next; } Edge;
Edge* adj[V];
void addEdge(int a, int b) { Edge* e = malloc(sizeof *e); e->to = b; e->next = adj[a]; adj[a] = e; Edge* f = malloc(sizeof *f); f->to = a; f->next = adj[b]; adj[b] = f; }
int main(void) {
  addEdge(0, 1); addEdge(0, 2); addEdge(1, 3); addEdge(2, 4);
  int queue[V], head = 0, tail = 0, seen[V] = {0};
  queue[tail++] = 0; seen[0] = 1;
  while (head < tail) { int u = queue[head++]; printf("%d ", u); for (Edge* e = adj[u]; e; e = e->next) if (!seen[e->to]) { seen[e->to] = 1; queue[tail++] = e->to; } }
  printf("\n");
  return 0;
}
