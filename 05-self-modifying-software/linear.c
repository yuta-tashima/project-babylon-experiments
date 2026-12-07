#include "lookup.h"

static int linear_search(const int32_t *values, uint32_t count, int32_t target, unsigned *comparisons) {
    for (uint32_t i = 0; i < count; ++i) {
        ++*comparisons;
        if (values[i] == target) return (int)i;
    }
    return -1;
}

static const char *proposal(unsigned comparisons) {
    if (comparisons < 128) return NULL;
    return "BABYLON-CHANGE 1 linear-v1 binary-v1 late-lookups-v1 fewer-comparisons";
}

int main(void) {
    return run_lookup(linear_search, proposal);
}
