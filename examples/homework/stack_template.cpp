#include <cstdio>
#include <vector>
template <typename T> class Stack {
  std::vector<T> items;
public:
  void push(const T& x) { items.push_back(x); }
  T pop() { T x = items.back(); items.pop_back(); return x; }
  bool empty() const { return items.empty(); }
};
int main() {
  Stack<int> s;
  for (int i = 1; i <= 4; i++) s.push(i * 10);
  int a = s.pop();
  std::printf("%d\n", a);
  return 0;
}
