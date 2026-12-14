#include <cstdio>
#include <string>
#include <unordered_map>
#include <vector>
int main() {
  std::unordered_map<std::string, std::vector<int>> idx;
  idx["a"].push_back(1); idx["b"].push_back(2); idx["a"].push_back(3);
  std::printf("%zu %zu\n", idx["a"].size(), idx.size());
  return 0;
}
