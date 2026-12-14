#include <stdio.h>
#include <stdlib.h>
typedef struct Term { int coef, exp; struct Term* next; } Term;
Term* add(Term* t, int c, int e) { Term* n = malloc(sizeof *n); n->coef = c; n->exp = e; n->next = t; return n; }
Term* sum(Term* a, Term* b) {
  Term* r = NULL; Term** tail = &r;
  while (a || b) {
    Term* n = malloc(sizeof *n); n->next = NULL;
    if (b == NULL || (a && a->exp > b->exp)) { n->coef = a->coef; n->exp = a->exp; a = a->next; }
    else if (a == NULL || b->exp > a->exp) { n->coef = b->coef; n->exp = b->exp; b = b->next; }
    else { n->coef = a->coef + b->coef; n->exp = a->exp; a = a->next; b = b->next; }
    *tail = n; tail = &n->next;
  }
  return r;
}
int main(void) {
  Term* p = add(add(add(NULL, 1, 0), 2, 1), 3, 2);
  Term* q = add(add(NULL, 4, 1), 5, 3);
  Term* s = sum(p, q);
  for (Term* t = s; t; t = t->next) printf("%dx^%d ", t->coef, t->exp);
  printf("\n");
  return 0;
}
