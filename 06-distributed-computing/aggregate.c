#include <stdint.h>
#include <unistd.h>

#define MAX_RECORDS 4096u
#define MAX_VALUE 1000000u

static int read_exact(uint8_t *bytes, size_t length) {
    while (length != 0) {
        ssize_t count = read(STDIN_FILENO, bytes, length);
        if (count <= 0) return 0;
        bytes += count;
        length -= (size_t)count;
    }
    return 1;
}

static uint32_t load_u32(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
           ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

static void store_le(uint8_t *bytes, uint64_t value, size_t length) {
    for (size_t i = 0; i < length; ++i) {
        bytes[i] = (uint8_t)value;
        value >>= 8;
    }
}

int main(void) {
    uint8_t header[8];
    if (!read_exact(header, sizeof(header)) || load_u32(header) != 0x31414442u) return 2;
    uint32_t count = load_u32(header + 4);
    if (count > MAX_RECORDS) return 2;

    uint64_t sum = 0, squares = 0;
    uint32_t min = 0, max = 0;
    for (uint32_t i = 0; i < count; ++i) {
        uint8_t record[4];
        if (!read_exact(record, sizeof(record))) return 2;
        uint32_t value = load_u32(record);
        if (value > MAX_VALUE) return 2;
        sum += value;
        squares += (uint64_t)value * value;
        if (i == 0 || value < min) min = value;
        if (value > max) max = value;
    }
    uint8_t trailing;
    if (read(STDIN_FILENO, &trailing, 1) != 0) return 2;

    uint8_t reply[32] = {'B', 'D', 'R', '1'};
    store_le(reply + 4, count, 4);
    store_le(reply + 8, sum, 8);
    store_le(reply + 16, squares, 8);
    store_le(reply + 24, min, 4);
    store_le(reply + 28, max, 4);
    return write(STDOUT_FILENO, reply, sizeof(reply)) == sizeof(reply) ? 0 : 3;
}
