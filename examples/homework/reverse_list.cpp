#include <cstdio>
struct Node { int val; Node* next; };
int main() {
  Node* head = nullptr;
  for (int i = 5; i >= 1; i--) head = new Node{i, head};
  Node* prev = nullptr;
  Node* cur = head;
  while (cur) {
    Node* next = cur->next;
    cur->next = prev;
    prev = cur;
    cur = next;
  }
  head = prev;
  for (Node* c = head; c; c = c->next) std::printf("%d ", c->val);
  std::printf("\n");
  return 0;
}
