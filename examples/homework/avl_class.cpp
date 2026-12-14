#include <initializer_list>
#include <cstdio>
#include <algorithm>
struct AVLNode { int key, height; AVLNode* left; AVLNode* right; };
int h(AVLNode* n) { return n ? n->height : 0; }
AVLNode* rotR(AVLNode* y) { AVLNode* x = y->left; y->left = x->right; x->right = y; y->height = 1 + std::max(h(y->left), h(y->right)); x->height = 1 + std::max(h(x->left), h(x->right)); return x; }
AVLNode* rotL(AVLNode* x) { AVLNode* y = x->right; x->right = y->left; y->left = x; x->height = 1 + std::max(h(x->left), h(x->right)); y->height = 1 + std::max(h(y->left), h(y->right)); return y; }
AVLNode* ins(AVLNode* n, int k) {
  if (!n) return new AVLNode{k, 1, nullptr, nullptr};
  if (k < n->key) n->left = ins(n->left, k); else n->right = ins(n->right, k);
  n->height = 1 + std::max(h(n->left), h(n->right));
  int b = h(n->left) - h(n->right);
  if (b > 1 && k < n->left->key) return rotR(n);
  if (b < -1 && k > n->right->key) return rotL(n);
  if (b > 1) { n->left = rotL(n->left); return rotR(n); }
  if (b < -1) { n->right = rotR(n->right); return rotL(n); }
  return n;
}
void pre(AVLNode* n) { if (!n) return; std::printf("%d ", n->key); pre(n->left); pre(n->right); }
int main() {
  AVLNode* root = nullptr;
  for (int k : {10, 20, 30, 40, 50, 25}) root = ins(root, k);
  pre(root); std::printf("\n");
  return 0;
}
