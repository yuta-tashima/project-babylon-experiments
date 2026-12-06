#ifndef BABYLON_ORDER_V1_H
#define BABYLON_ORDER_V1_H

#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define ORDER_PREFIX "BABYLON-ORDER 1 "
#define MAX_CENTS UINT32_C(100000000)
#define MAX_QUANTITY UINT32_C(1000)

static inline int order_integer(const char **cursor, const char *end, uint32_t *out) {
    const char *start = *cursor;
    uint32_t value = 0;
    while (*cursor < end && **cursor >= '0' && **cursor <= '9') {
        uint32_t digit = (uint32_t)(**cursor - '0');
        if (value > (MAX_CENTS - digit) / 10) return 0;
        value = value * 10 + digit;
        ++*cursor;
    }
    if (*cursor == start || (*start == '0' && *cursor - start > 1)) return 0;
    *out = value;
    return 1;
}

static inline int order_read(const char *prefix, uint32_t *first, uint32_t *second) {
    char wire[64];
    size_t length = fread(wire, 1, sizeof wire, stdin);
    size_t prefix_length = strlen(prefix);
    if (ferror(stdin) || length == sizeof wire || length <= prefix_length ||
        memcmp(wire, prefix, prefix_length) != 0) return 0;

    const char *cursor = wire + prefix_length;
    const char *end = wire + length;
    if (!order_integer(&cursor, end, first)) return 0;
    if (second && (cursor == end || *cursor++ != ' ' || !order_integer(&cursor, end, second))) {
        return 0;
    }
    return cursor == end - 1 && *cursor == '\n';
}

static inline int order_reply(const char *role, uint32_t value) {
    if (printf(ORDER_PREFIX "%s %" PRIu32 "\n", role, value) < 0) return 1;
    return fflush(stdout) == EOF;
}

#endif
