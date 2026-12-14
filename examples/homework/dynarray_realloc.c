#include <stdio.h>
#include <stdlib.h>
typedef struct { int* data; int size; int cap; } Vec;
void push(Vec* v, int x) { if (v->size == v->cap) { v->cap = v->cap ? v->cap * 2 : 2; v->data = realloc(v->data, v->cap * sizeof(int)); } v->data[v->size++] = x; }
int main(void) {
  Vec v = {NULL, 0, 0};
  for (int i = 1; i <= 5; i++) push(&v, i * 10);
  printf("%d %d %d\n", v.size, v.cap, v.data[4]);
  return 0;
}
