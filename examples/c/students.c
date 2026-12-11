/* An array of records sorted by GPA (insertion sort on structs). */
#include <stdio.h>
#include <string.h>

typedef struct { char name[20]; int id; double gpa; } Student;

int main(void) {
  Student s[4];
  const char *names[] = {"Ann", "Bob", "Cid", "Dee"};
  for (int i = 0; i < 4; i++) {
    strcpy(s[i].name, names[i]);
    s[i].id = 100 + i;
    s[i].gpa = 2.5 + i * 0.4;
  }
  for (int i = 1; i < 4; i++) {
    Student key = s[i];
    int j = i - 1;
    while (j >= 0 && s[j].gpa < key.gpa) { s[j + 1] = s[j]; j--; }
    s[j + 1] = key;
  }
  for (int i = 0; i < 4; i++) printf("%s ", s[i].name);
  printf("\n");
  return 0;
}
