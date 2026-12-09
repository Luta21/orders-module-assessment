import type { CustomerDto } from '@orders/shared';
import type { CustomerRow } from '../../db/types.ts';

// The one place a customer row becomes the shape the API sends. It names its members, so a column
// added to the table later (an address, say) reaches the client only by an edit here.
export function toCustomerDto(row: CustomerRow): CustomerDto {
  return {
    id: row.id,
    name: row.name,
    deliveryCountry: row.delivery_country,
    orderCurrency: row.order_currency,
  };
}
