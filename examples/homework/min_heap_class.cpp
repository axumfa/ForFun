#include <initializer_list>
#include <cstdio>
class MinHeap {
  int* arr; int cap; int size;
  void up(int i) { while (i > 0 && arr[(i - 1) / 2] > arr[i]) { int p = (i - 1) / 2; int t = arr[p]; arr[p] = arr[i]; arr[i] = t; i = p; } }
public:
  MinHeap(int c) : arr(new int[c]), cap(c), size(0) {}
  void insert(int v) { arr[size] = v; up(size); size++; }
  int top() const { return arr[0]; }
  int count() const { return size; }
};
int main() {
  MinHeap h(8);
  for (int v : {9, 4, 7, 1, 8}) h.insert(v);
  std::printf("%d %d\n", h.top(), h.count());
  return 0;
}
