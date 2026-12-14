#include <stdio.h>
#define N 7
typedef struct { int parent[N]; int rank[N]; } DSU;
int find(DSU* d, int x) { while (d->parent[x] != x) x = d->parent[x]; return x; }
void unite(DSU* d, int a, int b) { a = find(d, a); b = find(d, b); if (a == b) return; if (d->rank[a] < d->rank[b]) { int t = a; a = b; b = t; } d->parent[b] = a; if (d->rank[a] == d->rank[b]) d->rank[a]++; }
int main(void) {
  DSU d;
  for (int i = 0; i < N; i++) { d.parent[i] = i; d.rank[i] = 0; }
  unite(&d, 0, 1); unite(&d, 2, 3); unite(&d, 1, 3); unite(&d, 5, 6);
  printf("%d %d %d\n", find(&d, 3), find(&d, 4), find(&d, 6));
  return 0;
}
