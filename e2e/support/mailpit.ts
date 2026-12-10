import { URLS } from './env.ts';

// A small client of Mailpit's HTTP API (v1.34.1, pinned in docker-compose.yml). Read from the
// running container, not from memory: `GET /api/v1/messages` lists, `GET /api/v1/message/{id}`
// reads one (its `Text` and `HTML` parts), `DELETE /api/v1/messages` empties the mailbox.

export type MailMessage = {
  id: string;
  messageId: string;
  to: string[];
  from: string;
  subject: string;
  text: string;
};

type Address = { Address: string };
type ListedMessage = { ID: string; To: Address[] | null };
type ReadMessage = {
  ID: string;
  MessageID: string;
  From: Address | null;
  To: Address[] | null;
  Subject: string;
  Text: string;
};

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${URLS.mailpit}${path}`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Mailpit ${path} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Empty the mailbox. Called once before the run. */
export async function clearMailbox(): Promise<void> {
  const response = await fetch(`${URLS.mailpit}/api/v1/messages`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Mailpit could not be emptied (${response.status})`);
}

/** Every message addressed to `address`, newest first, with its text part. */
export async function messagesTo(address: string): Promise<MailMessage[]> {
  const listed = await get<{ messages: ListedMessage[] }>('/api/v1/messages?limit=200');
  const wanted = address.toLowerCase();
  const mine = listed.messages.filter((message) =>
    (message.To ?? []).some((to) => to.Address.toLowerCase() === wanted),
  );
  const read = await Promise.all(
    mine.map((message) => get<ReadMessage>(`/api/v1/message/${message.ID}`)),
  );
  return read.map((message) => ({
    id: message.ID,
    messageId: message.MessageID,
    to: (message.To ?? []).map((to) => to.Address),
    from: message.From?.Address ?? '',
    subject: message.Subject,
    text: message.Text,
  }));
}

/** Messages to `address` whose subject names the order, for example `ORD-100001`. */
export async function confirmationsFor(address: string, orderRef: string): Promise<MailMessage[]> {
  const all = await messagesTo(address);
  return all.filter((message) => message.subject.includes(orderRef));
}
