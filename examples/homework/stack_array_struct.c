#include <stdio.h>
#define MAX 8
typedef struct { int items[MAX]; int top; } Stack;
void push(Stack* s, int x) { s->items[++s->top] = x; }
int pop(Stack* s) { return s->items[s->top--]; }
int main(void) {
  Stack s; s.top = -1;
  for (int i = 1; i <= 4; i++) push(&s, i * i);
  int a = pop(&s);
  printf("%d %d\n", a, s.top);
  return 0;
}
