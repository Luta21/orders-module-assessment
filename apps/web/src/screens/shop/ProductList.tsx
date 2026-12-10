import type { Availability, ProductDto } from '@orders/shared';
import { Badge, Money, type BadgeTone } from '../../components/index.ts';

const AVAILABILITY: Record<Availability, { label: string; tone: BadgeTone }> = {
  in_stock: { label: 'In stock', tone: 'success' },
  backorder: { label: 'Backorder', tone: 'warning' },
  sold_out: { label: 'Sold out', tone: 'neutral' },
};

/** Below this many units a product says how few are left (`maxQuantity` is the smaller of 99 and stock). */
const LOW_STOCK_AT = 5;

type ProductCardProps = {
  product: ProductDto;
  /** How many of it are in the cart. */
  quantity: number;
  onQuantity: (productId: string, quantity: number) => void;
};

/**
 * One product. The quantity stepper is bounded by the server's `maxQuantity`: a sold-out product has
 * a maximum of 0, so its "increase" button never enables and it cannot reach the cart. A name is
 * only ever rendered as text.
 */
function ProductCard({ product, quantity, onQuantity }: ProductCardProps) {
  const availability = AVAILABILITY[product.availability];
  const canIncrease = quantity < product.maxQuantity;
  const lowStock = product.availability === 'in_stock' && product.maxQuantity < LOW_STOCK_AT;

  return (
    <li className="product">
      <h3 className="product-name">{product.name}</h3>
      <p className="product-description">{product.shortDescription}</p>
      <p className="product-price">
        <Money minor={product.unitNetMinor} currency={product.currency} />{' '}
        <span className="product-price-note">excluding VAT</span>
      </p>
      <p className="product-availability">
        <Badge tone={availability.tone}>{availability.label}</Badge>
        {lowStock ? <span className="product-low">Only {product.maxQuantity} left</span> : null}
      </p>
      <div role="group" aria-label={`Quantity of ${product.name}`} className="stepper">
        <button
          type="button"
          className="button button-secondary stepper-button"
          aria-label={`Decrease quantity of ${product.name}`}
          disabled={quantity < 1}
          onClick={() => {
            onQuantity(product.id, quantity - 1);
          }}
        >
          −
        </button>
        <span className="stepper-count">
          {quantity}
          <span className="visually-hidden"> in cart</span>
        </span>
        <button
          type="button"
          className="button button-secondary stepper-button"
          aria-label={`Increase quantity of ${product.name}`}
          disabled={!canIncrease}
          onClick={() => {
            onQuantity(product.id, quantity + 1);
          }}
        >
          +
        </button>
      </div>
    </li>
  );
}

export function ProductList({
  products,
  quantityOf,
  onQuantity,
}: {
  products: readonly ProductDto[];
  quantityOf: (productId: string) => number;
  onQuantity: (productId: string, quantity: number) => void;
}) {
  return (
    <ul className="product-list">
      {products.map((product) => (
        <ProductCard
          key={product.id}
          product={product}
          quantity={quantityOf(product.id)}
          onQuantity={onQuantity}
        />
      ))}
    </ul>
  );
}
