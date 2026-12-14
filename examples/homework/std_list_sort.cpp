#include <initializer_list>
#include <cstdio>
#include <list>
int main() {
  std::list<int> l = {5, 1, 4, 2};
  l.push_front(9);
  l.sort();
  for (int x : l) std::printf("%d ", x);
  std::printf("\n");
  return 0;
}
