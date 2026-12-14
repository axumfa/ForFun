#include <cstdio>
#include <queue>
const int N = 5;
int main() {
  int adj[N][N] = {};
  int edges[][2] = {{0, 1}, {0, 2}, {1, 3}, {2, 4}};
  for (auto& e : edges) { adj[e[0]][e[1]] = 1; adj[e[1]][e[0]] = 1; }
  bool seen[N] = {};
  std::queue<int> q; q.push(0); seen[0] = true;
  while (!q.empty()) {
    int u = q.front(); q.pop();
    std::printf("%d ", u);
    for (int v = 0; v < N; v++) if (adj[u][v] && !seen[v]) { seen[v] = true; q.push(v); }
  }
  std::printf("\n");
  return 0;
}
