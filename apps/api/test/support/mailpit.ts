import { GenericContainer, Wait } from 'testcontainers';

// A real Mailpit for the tests that need an SMTP server that behaves like one: it takes a message
// over the wire, lets the test read it back through its HTTP API, and, with chaos on, refuses a
// send with the reply code the test chooses (ledger rows MP-1 and MP-2 hold what was observed).
//
// The tag is pinned: v1.34.1 was what `latest` pointed at on 2026-12-09 (digest sha256:1c0beb8d...).

export const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1';

export type MailpitAddress = { Name: string; Address: string };

/** What the list and search calls return for each message. */
export type MailpitMessage = {
  /** Mailpit's own id (for the detail and header calls). */
  ID: string;
  /** The `Message-ID` header value, without its angle brackets. */
  MessageID: string;
  From: MailpitAddress;
  To: MailpitAddress[];
  Subject: string;
  Snippet: string;
  Created: string;
};

export type MailpitMessageDetail = MailpitMessage & { Text: string; HTML: string };

/** One chaos trigger: refuse with `ErrorCode` (400 to 599) for `Probability` percent of the sends. */
export type ChaosTrigger = { ErrorCode: number; Probability: number };

/** `Sender` refuses at MAIL FROM, `Recipient` at RCPT TO, `Authentication` at AUTH. */
export type Chaos = Partial<Record<'Sender' | 'Recipient' | 'Authentication', ChaosTrigger>>;

export type Mailpit = {
  /** Where an SMTP client connects. */
  smtpHost: string;
  smtpPort: number;
  /** `http://host:port`, no trailing slash. */
  apiUrl: string;
  /** Every message in the inbox, newest first. */
  messages(): Promise<MailpitMessage[]>;
  /** The messages whose `Message-ID` is `id` (angle brackets or not), exactly. */
  byMessageId(id: string): Promise<MailpitMessage[]>;
  detail(id: string): Promise<MailpitMessageDetail>;
  /** The raw headers of one message, each name with its list of values (names as Mailpit writes them). */
  headers(id: string): Promise<Record<string, string[]>>;
  /**
   * Sets the chaos triggers. The call REPLACES the whole configuration: a trigger left out goes
   * back to its default (reply 451 at probability 0, which is off), so `setChaos({})` switches
   * chaos off and setting one trigger clears the others (MP-1).
   */
  setChaos(chaos?: Chaos): Promise<void>;
  /** Empties the inbox. */
  clear(): Promise<void>;
  stop(): Promise<void>;
};

const SMTP_PORT = 1025;
const API_PORT = 8025;

export async function startMailpit(): Promise<Mailpit> {
  const container = await new GenericContainer(MAILPIT_IMAGE)
    .withExposedPorts(SMTP_PORT, API_PORT)
    .withEnvironment({ MP_ENABLE_CHAOS: 'true' })
    .withWaitStrategy(Wait.forHttp('/livez', API_PORT))
    .start();

  const host = container.getHost();
  const apiUrl = `http://${host}:${String(container.getMappedPort(API_PORT))}`;

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `Mailpit ${method} ${path} answered ${String(response.status)}: ${text.slice(0, 200)}`,
      );
    }
    // The read calls answer JSON; DELETE answers the plain text "ok".
    const isJson = (response.headers.get('content-type') ?? '').includes('json');
    return isJson ? (JSON.parse(text) as unknown) : undefined;
  }

  const listOf = (result: unknown): MailpitMessage[] =>
    (result as { messages: MailpitMessage[] }).messages;

  return {
    smtpHost: host,
    smtpPort: container.getMappedPort(SMTP_PORT),
    apiUrl,
    async messages() {
      return listOf(await call('GET', '/api/v1/messages?limit=500'));
    },
    async byMessageId(id) {
      const bare = id.replace(/^<|>$/g, '');
      const found = listOf(
        await call(
          'GET',
          `/api/v1/search?limit=500&query=${encodeURIComponent(`message-id:${bare}`)}`,
        ),
      );
      // The search is a match, not an equality: keep only the exact id.
      return found.filter((message) => message.MessageID === bare);
    },
    async detail(id) {
      return (await call('GET', `/api/v1/message/${id}`)) as MailpitMessageDetail;
    },
    async headers(id) {
      return (await call('GET', `/api/v1/message/${id}/headers`)) as Record<string, string[]>;
    },
    async setChaos(chaos = {}) {
      await call('PUT', '/api/v1/chaos', chaos);
    },
    async clear() {
      await call('DELETE', '/api/v1/messages');
    },
    async stop() {
      await container.stop();
    },
  };
}
