#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

enum { MAX_LINES = 8, MAX_QUANTITY = 1000, MAX_UNIT_CENTS = 100000 };
enum { HEADER_BYTES = 12, LINE_BYTES = 8, MAX_INPUT_BYTES = HEADER_BYTES + MAX_LINES * LINE_BYTES };
#define MAX_CENTS ((int64_t)MAX_LINES * MAX_QUANTITY * MAX_UNIT_CENTS)

static size_t read_request(uint8_t request[MAX_INPUT_BYTES + 1]) {
    size_t size = 0;
    while (size <= MAX_INPUT_BYTES) {
        __wasi_iovec_t iov = { request + size, MAX_INPUT_BYTES + 1 - size };
        size_t n;
        if (__wasi_fd_read(STDIN_FILENO, &iov, 1, &n) != 0) return 0;
        if (n == 0) return size;
        size += n;
    }
    return 0;
}

static uint32_t read_u32(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
           ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

// The validated amounts fit in at most nine decimal digits plus a sign.
static char *append_amount(char *output, const char *prefix, int64_t amount) {
    while (*prefix) *output++ = *prefix++;
    if (amount < 0) {
        *output++ = '-';
        amount = -amount;
    }
    char digits[9];
    size_t count = 0;
    do {
        digits[count++] = '0' + (char)(amount % 10);
        amount /= 10;
    } while (amount != 0);
    while (count != 0) *output++ = digits[--count];
    return output;
}

static int write_reply(const char *output, size_t size) {
    while (size != 0) {
        __wasi_ciovec_t iov = { (const uint8_t *)output, size };
        size_t n;
        if (__wasi_fd_write(STDOUT_FILENO, &iov, 1, &n) != 0 || n == 0) return 3;
        output += n;
        size -= n;
    }
    return 0;
}

int main(void) {
    uint8_t request[MAX_INPUT_BYTES + 1];
    size_t size = read_request(request);
    if (size < HEADER_BYTES || memcmp(request, "BRC1", 4) != 0) return 2;
    uint32_t count = read_u32(request + 4);
    uint32_t paid = read_u32(request + 8);
    if (count < 1 || count > MAX_LINES || paid > MAX_CENTS ||
        size != HEADER_BYTES + count * LINE_BYTES) return 2;

    int64_t subtotal = 0;
    for (uint32_t i = 0; i < count; ++i) {
        const uint8_t *line = request + HEADER_BYTES + i * LINE_BYTES;
        uint32_t quantity = read_u32(line);
        uint32_t unit = read_u32(line + 4);
        if (quantity < 1 || quantity > MAX_QUANTITY || unit > MAX_UNIT_CENTS) return 2;
        subtotal += (int64_t)quantity * unit;
    }

    char reply[128];
    char *end = append_amount(reply, "{\"subtotalCents\":", subtotal);
    end = append_amount(end, ",\"paidCents\":", paid);
    end = append_amount(end, ",\"outstandingCents\":", subtotal - (int64_t)paid);
    *end++ = '}';
    *end++ = '\n';
    return write_reply(reply, (size_t)(end - reply));
}
