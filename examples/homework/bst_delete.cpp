#include <initializer_list>
#include <cstdio>
struct Node { int key; Node* left; Node* right; };
Node* insert(Node* r, int k) {
  if (!r) return new Node{k, nullptr, nullptr};
  if (k < r->key) r->left = insert(r->left, k);
  else r->right = insert(r->right, k);
  return r;
}
Node* minNode(Node* r) { while (r->left) r = r->left; return r; }
Node* remove(Node* r, int k) {
  if (!r) return nullptr;
  if (k < r->key) r->left = remove(r->left, k);
  else if (k > r->key) r->right = remove(r->right, k);
  else {
    if (!r->left) { Node* t = r->right; delete r; return t; }
    if (!r->right) { Node* t = r->left; delete r; return t; }
    Node* s = minNode(r->right);
    r->key = s->key;
    r->right = remove(r->right, s->key);
  }
  return r;
}
void inorder(Node* r) { if (!r) return; inorder(r->left); std::printf("%d ", r->key); inorder(r->right); }
int main() {
  Node* root = nullptr;
  for (int k : {50, 30, 70, 20, 40, 60, 80}) root = insert(root, k);
  root = remove(root, 30);
  root = remove(root, 50);
  inorder(root); std::printf("\n");
  return 0;
}
