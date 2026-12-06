#include "order-v1.h"

int main(void) {
    uint32_t quantity;
    uint32_t unit_cents;
    if (!order_read(ORDER_PREFIX "subtotal ", &quantity, &unit_cents) ||
        quantity == 0 || quantity > MAX_QUANTITY || unit_cents > MAX_CENTS / quantity) {
        return 1;
    }
    return order_reply("subtotal", quantity * unit_cents);
}
