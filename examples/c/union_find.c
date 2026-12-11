/* Disjoint sets (union by rank + path compression) over 8 elements. */
#include <stdio.h>

int parent[8], rnk[8];

int find(int x) {
  if (parent[x] != x) parent[x] = find(parent[x]);
  return parent[x];
}

void unite(int a, int b) {
  a = find(a);
  b = find(b);
  if (a == b) return;
  if (rnk[a] < rnk[b]) { int t = a; a = b; b = t; }
  parent[b] = a;
  if (rnk[a] == rnk[b]) rnk[a]++;
}

int main(void) {
  for (int i = 0; i < 8; i++) { parent[i] = i; rnk[i] = 0; }
  unite(0, 1);
  unite(2, 3);
  unite(1, 3);
  unite(5, 6);
  for (int i = 0; i < 8; i++) printf("%d ", parent[i]);
  printf("\n");
  return 0;
}
