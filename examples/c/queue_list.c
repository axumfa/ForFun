/* A queue as a linked list; the queue itself (front/rear) lives on the heap. */
#include <stdio.h>
#include <stdlib.h>

typedef struct QNode { int key; struct QNode *next; } QNode;
typedef struct { QNode *front, *rear; } Queue;

void enqueue(Queue *q, int k) {
  QNode *t = malloc(sizeof(QNode));
  t->key = k;
  t->next = NULL;
  if (!q->rear) { q->front = q->rear = t; return; }
  q->rear->next = t;
  q->rear = t;
}

void dequeue(Queue *q) {
  if (!q->front) return;
  QNode *t = q->front;
  q->front = q->front->next;
  if (!q->front) q->rear = NULL;
  free(t);
}

int main(void) {
  Queue *q = calloc(1, sizeof(Queue));
  enqueue(q, 10);
  enqueue(q, 20);
  dequeue(q);
  enqueue(q, 30);
  enqueue(q, 40);
  for (QNode *p = q->front; p; p = p->next) printf("%d ", p->key);
  printf("\n");
  return 0;
}
