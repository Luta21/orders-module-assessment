import { useCallback, useState } from 'react';
import { emptyCart, withQuantity, type Cart } from './cart.ts';

const MAX_COUPON_LENGTH = 64;

/**
 * The cart state of the Shop. It lives in this component's memory only (design section 11), so
 * leaving the page, reloading it or switching customer starts a new, empty cart.
 */
export function useCart() {
  const [cart, setCart] = useState<Cart>(emptyCart);

  const setQuantity = useCallback((productId: string, quantity: number) => {
    setCart((current) => withQuantity(current, productId, quantity));
  }, []);

  const setCoupon = useCallback((coupon: string) => {
    setCart((current) => ({ ...current, coupon: coupon.slice(0, MAX_COUPON_LENGTH) }));
  }, []);

  return { cart, setQuantity, setCoupon };
}
