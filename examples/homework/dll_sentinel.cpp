#include <cstdio>
struct Node { int key; Node* prev; Node* next; };
struct List { Node head; Node tail; };
void init(List& l) { l.head.next = &l.tail; l.tail.prev = &l.head; l.head.prev = nullptr; l.tail.next = nullptr; }
void insertBack(List& l, int k) {
  Node* n = new Node{k, l.tail.prev, &l.tail};
  l.tail.prev->next = n;
  l.tail.prev = n;
}
int main() {
  List l; init(l);
  for (int k = 1; k <= 4; k++) insertBack(l, k * 10);
  for (Node* c = l.head.next; c != &l.tail; c = c->next) std::printf("%d ", c->key);
  std::printf("\n");
  return 0;
}
