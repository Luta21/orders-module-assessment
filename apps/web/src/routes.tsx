import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, type ComponentType } from 'react';
import { Link, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import { StatusRegion } from './components/index.ts';
import { useCustomer } from './customer/CustomerContext.tsx';

// The layout and the route table (design section 11). Each screen lives in
// `screens/<name>/<Name>Page.tsx` and default-exports one component. They are found with a glob, so
// a screen that is not built yet shows a placeholder and the file that adds it needs no change here.

type PageModule = { default?: ComponentType };
const pages = import.meta.glob<PageModule>('./screens/*/*Page.tsx', { eager: true });

function pageOrPlaceholder(file: string, title: string): ComponentType {
  const page = pages[`./screens/${file}`]?.default;
  if (page) return page;
  return function Placeholder() {
    return (
      <section>
        <h1>{title}</h1>
        <p>This screen is not built yet.</p>
      </section>
    );
  };
}

const ShopPage = pageOrPlaceholder('shop/ShopPage.tsx', 'Shop');
const OrderPage = pageOrPlaceholder('order/OrderPage.tsx', 'Order');
const OrdersPage = pageOrPlaceholder('orders/OrdersPage.tsx', 'Orders');

function NotFoundPage() {
  return (
    <section>
      <h1>Page not found</h1>
      <p>
        There is nothing at this address. <Link to="/">Back to the shop</Link>
      </p>
    </section>
  );
}

function Layout() {
  const { customer, clear } = useCustomer();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const main = useRef<HTMLElement>(null);

  // A new page replaces what the customer was looking at, and the control they used may be gone
  // (Place order, a row's link, the bank panel), which would leave focus on the document. So focus
  // moves to the main region, where the page begins. Not on the first render: a keyboard user who
  // has just opened the site starts at the skip link, as the browser puts them.
  const { pathname } = useLocation();
  const shownPath = useRef(pathname);
  useEffect(() => {
    if (shownPath.current === pathname) return;
    shownPath.current = pathname;
    main.current?.focus();
  }, [pathname]);

  function switchCustomer() {
    queryClient.clear();
    clear();
    // The button is about to go. On the shop the address does not change, so say where focus goes.
    main.current?.focus();
    void navigate('/');
  }

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="app-header">
        <p className="app-name">Orders</p>
        <nav aria-label="Main">
          <NavLink to="/" end>
            Shop
          </NavLink>
          <NavLink to="/orders" end>
            Orders
          </NavLink>
        </nav>
        {customer ? (
          <div className="app-customer">
            <span className="app-customer-name">{customer.name}</span>
            <button type="button" className="button button-quiet" onClick={switchCustomer}>
              Switch customer
            </button>
          </div>
        ) : null}
      </header>
      <main id="main" ref={main} tabIndex={-1}>
        {/* A new customer (or none) remounts the screen, so nothing of the last one survives. */}
        <Fragment key={customer?.id ?? 'anonymous'}>
          <Outlet />
        </Fragment>
      </main>
      <StatusRegion />
    </div>
  );
}

/** Everything inside a router: the layout and the four routes. */
export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<ShopPage />} />
        <Route path="orders/:id" element={<OrderPage />} />
        <Route path="orders" element={<OrdersPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
