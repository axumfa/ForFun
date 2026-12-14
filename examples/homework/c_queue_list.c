#include <stdio.h>
#include <stdlib.h>
typedef struct QNode { int val; struct QNode* next; } QNode;
typedef struct { QNode* front; QNode* rear; int size; } Queue;
void enqueue(Queue* q, int v) { QNode* n = malloc(sizeof *n); n->val = v; n->next = NULL; if (q->rear) q->rear->next = n; else q->front = n; q->rear = n; q->size++; }
int dequeue(Queue* q) { QNode* f = q->front; int v = f->val; q->front = f->next; if (!q->front) q->rear = NULL; free(f); q->size--; return v; }
int main(void) {
  Queue* q = calloc(1, sizeof *q);
  for (int i = 1; i <= 4; i++) enqueue(q, i * 5);
  int a = dequeue(q);
  printf("%d %d %d\n", a, q->size, q->front->val);
  return 0;
}
