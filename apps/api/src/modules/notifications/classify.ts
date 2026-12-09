// Email error classification (design section 8, "Confirmation email", step 3) and the redaction of
// addresses that goes with it. What is stored of a failed send (`email_notifications.last_error`,
// a jsonb column) holds the class, the SMTP code and at most 200 characters of the reply, and
// never an address: the reply of a server that refuses a recipient usually quotes it.

/** The marker an address is replaced by. */
const MARKER = '[recipient]';

/** At most this many characters of the reply are kept (design section 6, `last_error`). */
const TEXT_LIMIT = 200;

/**
 * Characters that end an address-like token: whitespace, angle brackets, parentheses, commas and
 * semicolons. A quote, a colon, a bracket or an equals sign does not, so a token such as
 * `rcpt=bob@example.com.` or `"bob@example.com"` goes whole. That is the point: the rule is
 * deliberately loose and over-redacts, because leaking an address is worse than losing a word.
 */
const TOKEN = /[^\s<>(),;]+/g;

/**
 * Replaces every token that contains an `@` with `[recipient]`, whatever else the token holds, so
 * `<bob@example.com>` becomes `<[recipient]>` and an upper-case or odd-looking address goes too.
 * The scan is one pass over the text (no backtracking), so a long reply costs time in proportion
 * to its length.
 */
export function redactAddresses(text: string): string {
  return text.replace(TOKEN, (token) => (token.includes('@') ? MARKER : token));
}

export type EmailErrorClassification = {
  /** `permanent` only for a 5xx reply; everything else is worth another try. */
  kind: 'transient' | 'permanent';
  /** The error's `code` (nodemailer's `ECONNECTION`, `EENVELOPE`, ...), else its name, else `Error`. */
  class: string;
  /** The SMTP reply code, 100 to 599, or null when the error has none (a dropped connection). */
  smtpCode: number | null;
  /** The reply with addresses redacted and control characters removed, at most 200 characters. */
  text: string;
};

function field(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function replyCode(error: unknown): number | null {
  const code = field(error, 'responseCode');
  return typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599
    ? code
    : null;
}

/**
 * The reply as it may be stored. The order matters: addresses are replaced first (a control
 * character inside an address must not split it into pieces that survive), then control characters
 * become a space (a NUL cannot be stored in jsonb, and a line break would split a log line), then
 * the text is made well-formed and cut, so an address cut in half by the limit leaves nothing and a
 * surrogate pair is never torn.
 */
function storableText(raw: string): string {
  const cut = redactAddresses(raw)
    .replace(/\p{Cc}+/gu, ' ')
    .toWellFormed()
    .slice(0, TEXT_LIMIT);
  const last = cut.charCodeAt(cut.length - 1);
  // A high surrogate at the end means the cut fell between the two halves of one character.
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Decides what a failed send means. A 5xx reply is permanent: the notification is `dead` at once.
 * Everything else is transient and is retried on the queue's budget: a 4xx, a dropped connection, a
 * timeout, and an error nobody classified (a bug in the handler ends in the dead-letter queue, never
 * in an endless loop and never lost).
 */
export function classifyEmailError(error: unknown): EmailErrorClassification {
  const smtpCode = replyCode(error);
  return {
    kind: (smtpCode ?? 0) >= 500 ? 'permanent' : 'transient',
    class: nonEmptyString(field(error, 'code')) ?? nonEmptyString(field(error, 'name')) ?? 'Error',
    smtpCode,
    text: storableText(
      nonEmptyString(field(error, 'response')) ?? nonEmptyString(field(error, 'message')) ?? '',
    ),
  };
}
