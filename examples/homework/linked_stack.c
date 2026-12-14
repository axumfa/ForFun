#include <stdio.h>
#include <stdlib.h>
typedef struct Node { int val; struct Node* next; } Node;
typedef struct { Node* top; int size; } Stack;
void push(Stack* s, int v) { Node* n = malloc(sizeof *n); n->val = v; n->next = s->top; s->top = n; s->size++; }
int pop(Stack* s) { Node* t = s->top; int v = t->val; s->top = t->next; free(t); s->size--; return v; }
int main(void) {
  Stack s = {NULL, 0};
  push(&s, 1); push(&s, 2); push(&s, 3);
  int a = pop(&s);
  printf("%d %d %d\n", a, s.size, s.top->val);
  return 0;
}
