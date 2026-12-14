#include <stdio.h>
#include <stdlib.h>
typedef struct Node { int data; struct Node *prev, *next; } Node;
Node* append(Node* head, int d) { Node* n = malloc(sizeof *n); n->data = d; n->next = NULL; if (!head) { n->prev = NULL; return n; } Node* c = head; while (c->next) c = c->next; c->next = n; n->prev = c; return head; }
Node* removeValue(Node* head, int d) { for (Node* c = head; c; c = c->next) if (c->data == d) { if (c->prev) c->prev->next = c->next; else head = c->next; if (c->next) c->next->prev = c->prev; free(c); break; } return head; }
int main(void) {
  Node* head = NULL;
  for (int i = 1; i <= 5; i++) head = append(head, i * 11);
  head = removeValue(head, 33);
  for (Node* c = head; c; c = c->next) printf("%d ", c->data);
  printf("\n");
  return 0;
}
