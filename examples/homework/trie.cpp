#include <cstdio>
struct Trie { Trie* children[26]; bool end; };
Trie* make() { Trie* t = new Trie(); return t; }
void insert(Trie* r, const char* w) { for (; *w; w++) { int c = *w - 'a'; if (!r->children[c]) r->children[c] = make(); r = r->children[c]; } r->end = true; }
int count(Trie* r) { int n = r->end; for (int i = 0; i < 26; i++) if (r->children[i]) n += count(r->children[i]); return n; }
int main() {
  Trie* root = make();
  insert(root, "cat"); insert(root, "car"); insert(root, "dog");
  std::printf("%d\n", count(root));
  return 0;
}
