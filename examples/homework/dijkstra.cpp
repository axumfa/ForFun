#include <climits>
#include <cstdio>
#include <functional>
#include <queue>
#include <utility>
#include <vector>
int main() {
  int n = 4;
  std::vector<std::vector<std::pair<int, int>>> g(n);
  g[0].push_back({1, 4}); g[0].push_back({2, 1}); g[2].push_back({1, 2}); g[1].push_back({3, 1});
  std::vector<int> dist(n, INT_MAX);
  std::priority_queue<std::pair<int, int>, std::vector<std::pair<int, int>>, std::greater<>> pq;
  dist[0] = 0; pq.push({0, 0});
  while (!pq.empty()) {
    auto [d, u] = pq.top(); pq.pop();
    if (d > dist[u]) continue;
    for (auto [v, w] : g[u]) if (dist[u] + w < dist[v]) { dist[v] = dist[u] + w; pq.push({dist[v], v}); }
  }
  for (int d : dist) std::printf("%d ", d);
  std::printf("\n");
  return 0;
}
