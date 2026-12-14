#include <cstdio>
#include <vector>
class Graph {
  int V;
  std::vector<std::vector<int>> adj;
public:
  Graph(int v) : V(v), adj(v) {}
  void addEdge(int a, int b) { adj[a].push_back(b); adj[b].push_back(a); }
  void dfs(int u, std::vector<bool>& seen) {
    seen[u] = true; std::printf("%d ", u);
    for (int w : adj[u]) if (!seen[w]) dfs(w, seen);
  }
};
int main() {
  Graph g(5);
  g.addEdge(0, 1); g.addEdge(0, 2); g.addEdge(1, 3); g.addEdge(2, 4);
  std::vector<bool> seen(5, false);
  g.dfs(0, seen); std::printf("\n");
  return 0;
}
