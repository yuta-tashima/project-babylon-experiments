#include "order-v1.h"

int main(void) {
    uint32_t cents;
    if (!order_read(ORDER_PREFIX "discount ", &cents, NULL)) return 1;
    return order_reply("discount", cents - cents / 10);
}
