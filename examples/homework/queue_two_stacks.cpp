#include <cstdio>
#include <stack>
struct Queue {
  std::stack<int> in, out;
  void push(int x) { in.push(x); }
  int pop() {
    if (out.empty()) while (!in.empty()) { out.push(in.top()); in.pop(); }
    int x = out.top(); out.pop(); return x;
  }
};
int main() {
  Queue q;
  for (int i = 1; i <= 4; i++) q.push(i);
  int a = q.pop();
  q.push(5);
  std::printf("%d %zu %zu\n", a, q.in.size(), q.out.size());
  return 0;
}
