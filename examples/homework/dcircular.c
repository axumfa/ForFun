#include <stdio.h>
#include <stdlib.h>
typedef struct Node { int v; struct Node *prev, *next; } Node;
int main(void) {
  Node* head = NULL;
  for (int i = 1; i <= 4; i++) {
    Node* n = malloc(sizeof *n); n->v = i;
    if (!head) { n->prev = n->next = n; head = n; }
    else { Node* tail = head->prev; tail->next = n; n->prev = tail; n->next = head; head->prev = n; }
  }
  Node* c = head; do { printf("%d ", c->v); c = c->next; } while (c != head);
  printf("\n");
  return 0;
}
