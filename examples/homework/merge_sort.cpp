#include <cstdio>
void merge(int* a, int lo, int mid, int hi, int* tmp) {
  int i = lo, j = mid, k = lo;
  while (i < mid && j < hi) tmp[k++] = a[i] <= a[j] ? a[i++] : a[j++];
  while (i < mid) tmp[k++] = a[i++];
  while (j < hi) tmp[k++] = a[j++];
  for (k = lo; k < hi; k++) a[k] = tmp[k];
}
void sort(int* a, int lo, int hi, int* tmp) { if (hi - lo < 2) return; int mid = (lo + hi) / 2; sort(a, lo, mid, tmp); sort(a, mid, hi, tmp); merge(a, lo, mid, hi, tmp); }
int main() {
  int a[6] = {5, 2, 9, 1, 6, 3}, tmp[6];
  sort(a, 0, 6, tmp);
  for (int x : a) std::printf("%d ", x);
  std::printf("\n");
  return 0;
}
