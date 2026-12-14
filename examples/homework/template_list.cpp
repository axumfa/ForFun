#include <initializer_list>
#include <iostream>
template <typename T>
class LinkedList {
  struct Node { T data; Node* next; };
  Node* head = nullptr;
  int count = 0;
public:
  void pushBack(T v) {
    Node* n = new Node{v, nullptr};
    if (!head) { head = n; } else { Node* c = head; while (c->next) c = c->next; c->next = n; }
    count++;
  }
  void print() const { for (Node* c = head; c; c = c->next) std::cout << c->data << " "; std::cout << "\n"; }
};
int main() {
  LinkedList<int> list;
  for (int v : {4, 8, 15, 16}) list.pushBack(v);
  list.print();
  return 0;
}
