#include <cstdio>
#include <list>
#include <string>
#include <utility>
#include <vector>
struct Table {
  std::vector<std::list<std::pair<std::string, int>>> buckets;
  Table(int n) : buckets(n) {}
  int h(const std::string& k) const { int s = 0; for (char c : k) s += c; return s % (int)buckets.size(); }
  void put(const std::string& k, int v) { buckets[h(k)].push_back({k, v}); }
};
int main() {
  Table t(4);
  t.put("ab", 1); t.put("ba", 2); t.put("cd", 3);
  std::printf("%zu %zu\n", t.buckets[(195) % 4].size(), t.buckets.size());
  return 0;
}
