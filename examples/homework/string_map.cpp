#include <initializer_list>
#include <iostream>
#include <map>
#include <string>
int main() {
  std::map<std::string, int> freq;
  for (std::string w : {"the", "cat", "the", "hat", "cat", "the"}) freq[w]++;
  for (const auto& [w, c] : freq) std::cout << w << ":" << c << " ";
  std::cout << "\n";
  return 0;
}
