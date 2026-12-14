#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef struct Student { char name[20]; int id; struct Student* next; } Student;
Student* insertSorted(Student* head, const char* name, int id) {
  Student* s = malloc(sizeof *s);
  strcpy(s->name, name); s->id = id; s->next = NULL;
  if (!head || id < head->id) { s->next = head; return s; }
  Student* c = head;
  while (c->next && c->next->id < id) c = c->next;
  s->next = c->next; c->next = s;
  return head;
}
int main(void) {
  Student* head = NULL;
  head = insertSorted(head, "Ana", 30);
  head = insertSorted(head, "Bo", 10);
  head = insertSorted(head, "Cy", 20);
  for (Student* c = head; c; c = c->next) printf("%s:%d ", c->name, c->id);
  printf("\n");
  return 0;
}
