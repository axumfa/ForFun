#include <cstdio>
#include <queue>
struct Node { int v; Node* left; Node* right; };
int main() {
  Node* root = new Node{1, new Node{2, new Node{4, nullptr, nullptr}, nullptr}, new Node{3, nullptr, new Node{5, nullptr, nullptr}}};
  std::queue<Node*> q; q.push(root);
  while (!q.empty()) { Node* c = q.front(); q.pop(); std::printf("%d ", c->v); if (c->left) q.push(c->left); if (c->right) q.push(c->right); }
  std::printf("\n");
  return 0;
}
