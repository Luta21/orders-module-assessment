import { CustomerLookupRequest } from '@orders/shared';
import { useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client.ts';
import { ErrorBanner } from '../../components/index.ts';
import { useCustomer } from '../../customer/CustomerContext.tsx';

const NOT_FOUND = 'We could not find a customer with that email address. Check it and try again.';
const NOT_VALID = 'Enter a valid email address, for example name@example.com.';

/**
 * The first step of the Shop: the email address identifies the customer (it is not a login). An
 * address that is unknown is shown by the field and nothing is stored: only a successful lookup
 * writes the customer.
 */
export function IdentifyForm() {
  const { identify } = useCustomer();
  const [email, setEmail] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  async function lookUp() {
    if (busyRef.current) return;
    const parsed = CustomerLookupRequest.safeParse({ email });
    setFailure(null);
    if (!parsed.success) {
      setFieldError(NOT_VALID);
      return;
    }
    setFieldError(null);
    busyRef.current = true;
    setBusy(true);
    try {
      await identify(parsed.data.email);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'customer_not_found')
        setFieldError(NOT_FOUND);
      else setFailure(error);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void lookUp();
  }

  return (
    <form
      className="card identify"
      noValidate
      onSubmit={onSubmit}
      aria-labelledby="identify-heading"
    >
      <h2 id="identify-heading">Who is ordering?</h2>
      <p id="identify-help">
        Enter the email address of your customer account to see the products and prices for you.
        This identifies you; it is not a login.
      </p>
      {failure === null ? null : <ErrorBanner error={failure} />}
      <div className="field">
        <label htmlFor="identify-email">Email address</label>
        <input
          id="identify-email"
          type="email"
          autoComplete="email"
          value={email}
          aria-invalid={fieldError === null ? undefined : true}
          aria-describedby={fieldError === null ? 'identify-help' : 'identify-help identify-error'}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
        />
        {fieldError === null ? null : (
          <p id="identify-error" className="field-error" role="alert">
            {fieldError}
          </p>
        )}
      </div>
      <button type="submit" className="button" disabled={busy}>
        {busy ? 'Looking you up…' : 'Continue'}
      </button>
    </form>
  );
}
