#include <cstdio>
int parent[6], rnk[6];
int find(int x) { return parent[x] == x ? x : parent[x] = find(parent[x]); }
void unite(int a, int b) { a = find(a); b = find(b); if (a == b) return; if (rnk[a] < rnk[b]) { int t = a; a = b; b = t; } parent[b] = a; if (rnk[a] == rnk[b]) rnk[a]++; }
int main() {
  for (int i = 0; i < 6; i++) parent[i] = i;
  unite(0, 1); unite(2, 3); unite(1, 3); unite(4, 5);
  std::printf("%d %d\n", find(3), find(5));
  return 0;
}
