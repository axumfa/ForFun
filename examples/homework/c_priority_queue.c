#include <stdio.h>
#define MAXN 10
typedef struct { int heap[MAXN]; int size; } PQ;
void swap(int* a, int* b) { int t = *a; *a = *b; *b = t; }
void pq_push(PQ* q, int x) { int i = q->size++; q->heap[i] = x; while (i > 0 && q->heap[(i - 1) / 2] < q->heap[i]) { swap(&q->heap[i], &q->heap[(i - 1) / 2]); i = (i - 1) / 2; } }
int main(void) {
  PQ q = {{0}, 0};
  int vals[] = {3, 9, 4, 7, 1};
  for (int i = 0; i < 5; i++) pq_push(&q, vals[i]);
  printf("%d %d\n", q.heap[0], q.size);
  return 0;
}
