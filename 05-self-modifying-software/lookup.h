#ifndef BABYLON_LOOKUP_H
#define BABYLON_LOOKUP_H

#include <stdint.h>
#include <string.h>
#include <wasi/api.h>

enum { MAX_VALUES = 64, MAX_TARGETS = 16, HEADER_BYTES = 16 };
enum { MAX_REQUEST_BYTES = HEADER_BYTES + 4 * (MAX_VALUES + MAX_TARGETS) };

static size_t read_request(uint8_t *request) {
    size_t size = 0;
    while (size <= MAX_REQUEST_BYTES) {
        __wasi_iovec_t iov = { request + size, MAX_REQUEST_BYTES + 1 - size };
        size_t n;
        if (__wasi_fd_read(0, &iov, 1, &n) != 0) return 0;
        if (n == 0) return size;
        size += n;
    }
    return 0;
}

static uint32_t read_u32(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
           ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

static int32_t read_i32(const uint8_t *bytes) {
    uint32_t value = read_u32(bytes);
    return value <= INT32_MAX ? (int32_t)value : (int32_t)((int64_t)value - (INT64_C(1) << 32));
}

static char *append_text(char *out, const char *text) {
    while (*text) *out++ = *text++;
    return out;
}

// The wire only uses -1, indices through 63, and counts through 1024.
static char *append_number(char *out, int value) {
    *out++ = ' ';
    if (value == -1) return append_text(out, "-1");
    char digits[4];
    size_t count = 0;
    do {
        digits[count++] = '0' + (char)(value % 10);
        value /= 10;
    } while (value != 0);
    while (count != 0) *out++ = digits[--count];
    return out;
}

static int write_reply(const char *reply, size_t remaining) {
    while (remaining != 0) {
        __wasi_ciovec_t iov = { (const uint8_t *)reply, remaining };
        size_t n;
        if (__wasi_fd_write(1, &iov, 1, &n) != 0 || n == 0) return 3;
        reply += n;
        remaining -= n;
    }
    return 0;
}

typedef int (*search_fn)(const int32_t *, uint32_t, int32_t, unsigned *);
typedef const char *(*proposal_fn)(unsigned);

static int run_lookup(search_fn search, proposal_fn propose) {
    uint8_t request[MAX_REQUEST_BYTES + 1];
    size_t size = read_request(request);
    if (size < HEADER_BYTES || memcmp(request, "BLK1", 4) != 0) return 2;
    uint32_t mode = read_u32(request + 4);
    uint32_t count = read_u32(request + 8);
    uint32_t targets = read_u32(request + 12);
    if (mode > 1 || count > MAX_VALUES || targets == 0 || targets > MAX_TARGETS ||
        size != HEADER_BYTES + 4 * (count + targets)) return 2;

    const uint8_t *next = request + HEADER_BYTES;
    int32_t values[MAX_VALUES];
    for (uint32_t i = 0; i < count; ++i, next += 4) {
        values[i] = read_i32(next);
        if (i > 0 && values[i - 1] >= values[i]) return 2;
    }

    int results[MAX_TARGETS];
    unsigned comparisons = 0;
    for (uint32_t i = 0; i < targets; ++i, next += 4) {
        results[i] = search(values, count, read_i32(next), &comparisons);
    }

    char reply[256];
    char *end = append_text(reply, "BABYLON-LOOKUP 1");
    end = append_number(end, (int)comparisons);
    for (uint32_t i = 0; i < targets; ++i) end = append_number(end, results[i]);
    *end++ = '\n';
    if (mode == 1 && propose != NULL) {
        const char *change = propose(comparisons);
        if (change != NULL) {
            end = append_text(end, change);
            end = append_number(end, (int)comparisons);
            *end++ = '\n';
        }
    }
    return write_reply(reply, (size_t)(end - reply));
}

#endif
