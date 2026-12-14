#include <cstdio>
long long memo[20];
long long fib(int n) { if (n < 2) return n; if (memo[n]) return memo[n]; return memo[n] = fib(n - 1) + fib(n - 2); }
int main() {
  long long r = fib(10);
  std::printf("%lld\n", r);
  return 0;
}
