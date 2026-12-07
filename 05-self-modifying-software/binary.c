#include "lookup.h"

static int binary_search(const int32_t *values, uint32_t count, int32_t target, unsigned *comparisons) {
    uint32_t low = 0;
    uint32_t high = count;
    while (low < high) {
        uint32_t mid = low + (high - low) / 2;
        int32_t value = values[mid];
        ++*comparisons;
        if (value == target) return (int)mid;
        if (value < target) low = mid + 1;
        else high = mid;
    }
    return -1;
}

int main(void) {
    return run_lookup(binary_search, NULL);
}
