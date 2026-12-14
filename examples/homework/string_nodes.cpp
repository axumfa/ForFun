#include <initializer_list>
#include <iostream>
#include <string>
struct Song { std::string title; int year; Song* next; };
int main() {
  Song* head = nullptr;
  for (auto t : {"Yesterday", "Imagine", "Hey Jude"}) head = new Song{t, 1965, head};
  for (Song* s = head; s; s = s->next) std::cout << s->title << " ";
  std::cout << "\n";
  return 0;
}
