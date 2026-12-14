#include <cstdio>
#include <map>
#include <vector>
int main() {
  std::map<int, std::vector<int>> g;
  g[1].push_back(2); g[1].push_back(3); g[2].push_back(4); g[3].push_back(4);
  int edges = 0;
  for (auto& [u, vs] : g) edges += (int)vs.size();
  std::printf("%d\n", edges);
  return 0;
}
