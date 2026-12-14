#include <cstdio>
struct Expr { char op; int val; Expr* left; Expr* right; };
int eval(Expr* e) { if (!e->op) return e->val; int a = eval(e->left), b = eval(e->right); return e->op == '+' ? a + b : a * b; }
int main() {
  Expr* e = new Expr{'*', 0, new Expr{'+', 0, new Expr{0, 2, nullptr, nullptr}, new Expr{0, 3, nullptr, nullptr}}, new Expr{0, 4, nullptr, nullptr}};
  std::printf("%d\n", eval(e));
  return 0;
}
