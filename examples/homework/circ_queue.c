#include <stdio.h>
#define CAP 5
typedef struct { int data[CAP]; int front, rear, count; } Queue;
void enqueue(Queue* q, int x) { q->data[q->rear] = x; q->rear = (q->rear + 1) % CAP; q->count++; }
int dequeue(Queue* q) { int x = q->data[q->front]; q->front = (q->front + 1) % CAP; q->count--; return x; }
int main(void) {
  Queue q = {{0}, 0, 0, 0};
  for (int i = 1; i <= 4; i++) enqueue(&q, i);
  int a = dequeue(&q), b = dequeue(&q);
  enqueue(&q, 5); enqueue(&q, 6);
  printf("%d %d %d\n", a, b, q.count);
  return 0;
}
