#include <cstdio>
struct Node { int val; Node* next; };
int main() {
  Node* tail = nullptr;
  for (int i = 1; i <= 5; i++) {
    Node* n = new Node{i, nullptr};
    if (!tail) { n->next = n; } else { n->next = tail->next; tail->next = n; }
    tail = n;
  }
  Node* c = tail->next;
  do { std::printf("%d ", c->val); c = c->next; } while (c != tail->next);
  std::printf("\n");
  return 0;
}
