#include <stdio.h>
#define CAP 7
typedef struct { int key; int val; int state; } Slot;   /* state: 0 empty, 1 used, 2 deleted */
int h(int k) { return k % CAP; }
void put(Slot* t, int k, int v) { int i = h(k); while (t[i].state == 1 && t[i].key != k) i = (i + 1) % CAP; t[i].key = k; t[i].val = v; t[i].state = 1; }
void del(Slot* t, int k) { int i = h(k); while (t[i].state != 0) { if (t[i].state == 1 && t[i].key == k) { t[i].state = 2; return; } i = (i + 1) % CAP; } }
int main(void) {
  Slot table[CAP] = {0};
  put(table, 3, 30); put(table, 10, 100); put(table, 17, 170); del(table, 10);
  for (int i = 0; i < CAP; i++) printf("%d:%d ", i, table[i].state == 1 ? table[i].key : -1);
  printf("\n");
  return 0;
}
