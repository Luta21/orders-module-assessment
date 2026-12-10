import { useCustomer } from '../../customer/CustomerContext.tsx';
import '../../styles/shop.css';
import { Checkout } from './Checkout.tsx';
import { IdentifyForm } from './IdentifyForm.tsx';

/** The Shop screen (design section 11): identify, choose products, review the quote, place the order. */
export default function ShopPage() {
  const { customer } = useCustomer();
  return (
    <div className="shop">
      <h1>Shop</h1>
      {customer === null ? <IdentifyForm /> : <Checkout key={customer.id} customer={customer} />}
    </div>
  );
}
