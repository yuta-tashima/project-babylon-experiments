#include <stdio.h>
#include <stdint.h>
#include <inttypes.h>

int main(void) {
    int n = 0;
    int64_t total = 0;
    if (scanf("%d", &n) != 1 || n < 1 || n > 1000) return 2;
    for (int i = 0; i < n; ++i) {
        int amount = 0;
        if (scanf("%d", &amount) != 1 || amount < 0 || amount > 1000000) return 2;
        total += amount;
    }
    printf("{\"count\":%d,\"total\":%" PRId64 "}\n", n, total);
    return 0;
}
