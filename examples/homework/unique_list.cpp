#include <cstdio>
#include <memory>
struct Node { int val; std::unique_ptr<Node> next; };
int main() {
  std::unique_ptr<Node> head;
  for (int i = 3; i >= 1; i--) { auto n = std::make_unique<Node>(); n->val = i; n->next = std::move(head); head = std::move(n); }
  for (Node* c = head.get(); c; c = c->next.get()) std::printf("%d ", c->val);
  std::printf("\n");
  return 0;
}
