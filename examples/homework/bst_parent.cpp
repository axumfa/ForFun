#include <initializer_list>
#include <cstdio>
struct Node { int key; Node* left; Node* right; Node* parent; };
Node* insert(Node* root, int k) {
  Node* n = new Node{k, nullptr, nullptr, nullptr};
  if (!root) return n;
  Node* c = root; Node* p = nullptr;
  while (c) { p = c; c = k < c->key ? c->left : c->right; }
  n->parent = p;
  if (k < p->key) p->left = n; else p->right = n;
  return root;
}
void inorder(Node* r) { if (!r) return; inorder(r->left); std::printf("%d ", r->key); inorder(r->right); }
int main() {
  Node* root = nullptr;
  for (int k : {8, 3, 10, 1, 6, 14}) root = insert(root, k);
  inorder(root); std::printf("\n");
  return 0;
}
