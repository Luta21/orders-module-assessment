import { useCallback, useEffect, useState } from 'react';
import { emptyCart, loadCart, saveCart, withQuantity, type Cart } from './cart.ts';

const MAX_COUPON_LENGTH = 64;

/** The cart state of the Shop: read from `localStorage` once, written back on every change. */
export function useCart() {
  const [cart, setCart] = useState<Cart>(loadCart);

  useEffect(() => {
    saveCart(cart);
  }, [cart]);

  const setQuantity = useCallback((productId: string, quantity: number) => {
    setCart((current) => withQuantity(current, productId, quantity));
  }, []);

  const setCoupon = useCallback((coupon: string) => {
    setCart((current) => ({ ...current, coupon: coupon.slice(0, MAX_COUPON_LENGTH) }));
  }, []);

  /** Empties the cart and its stored copy now, so the key is gone even if the page unmounts first. */
  const reset = useCallback(() => {
    saveCart(emptyCart);
    setCart(emptyCart);
  }, []);

  return { cart, setCart, setQuantity, setCoupon, reset };
}
