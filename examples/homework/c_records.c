#include <stdio.h>
#include <string.h>
typedef struct { char name[16]; int id; double gpa; } Student;
int main(void) {
  Student s[3];
  strcpy(s[0].name, "Ada"); s[0].id = 7; s[0].gpa = 3.9;
  strcpy(s[1].name, "Linus"); s[1].id = 3; s[1].gpa = 3.1;
  strcpy(s[2].name, "Grace"); s[2].id = 5; s[2].gpa = 3.7;
  int best = 0;
  for (int i = 1; i < 3; i++) if (s[i].gpa > s[best].gpa) best = i;
  printf("%s\n", s[best].name);
  return 0;
}
