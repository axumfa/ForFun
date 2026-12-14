#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define BUCKETS 5
typedef struct Entry { char key[16]; int value; struct Entry* next; } Entry;
typedef struct { Entry* buckets[BUCKETS]; int count; } HashTable;
unsigned hash(const char* s) { unsigned h = 0; while (*s) h = h * 31 + (unsigned char)*s++; return h % BUCKETS; }
void put(HashTable* t, const char* k, int v) { unsigned b = hash(k); Entry* e = malloc(sizeof *e); strcpy(e->key, k); e->value = v; e->next = t->buckets[b]; t->buckets[b] = e; t->count++; }
int main(void) {
  HashTable t = {{NULL}, 0};
  put(&t, "apple", 1); put(&t, "pear", 2); put(&t, "fig", 3); put(&t, "kiwi", 4);
  printf("%d\n", t.count);
  return 0;
}
