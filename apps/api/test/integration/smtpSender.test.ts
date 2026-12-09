import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyEmailError } from '../../src/modules/notifications/classify.ts';
import type { EmailMessage } from '../../src/modules/notifications/ports.ts';
import {
  SmtpEmailSender,
  smtpTransportOptions,
} from '../../src/modules/notifications/smtpSender.ts';
import { startMailpit } from '../support/mailpit.ts';
import type { Chaos, Mailpit } from '../support/mailpit.ts';

// The SMTP sender against a real SMTP server (design section 8, "Confirmation email"; ledger rows
// MP-1 and MP-2). Mailpit takes the message over the wire and the test reads it back through
// Mailpit's HTTP API, never through what the sender returns. Mailpit's chaos mode makes it refuse
// a send with the reply code the test picks; the failures that are not a reply (a closed port, a
// dropped connection, a server that never speaks) come from small `net` servers made and closed
// inside the test that needs them.

const ADDRESS = 'customer@example.com';

function message(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    to: ADDRESS,
    from: 'orders@example.com',
    messageId: `<smtp-sender-${randomUUID()}@orders.local>`,
    subject: 'Order ORD-100001 confirmed',
    text: 'Order ORD-100001 confirmed\n\n2 x Armchair: £250.00\nTotal: £1,294.81\n',
    html: '<!doctype html><html lang="en"><body><p>2 x Tom &amp; Jerry: £250.00</p></body></html>',
    ...overrides,
  };
}

// ---- servers that are not Mailpit -----------------------------------------------------------

type Stub = { port: number; close(): Promise<void> };

/** Listens on a free local port; `close` drops every open connection and stops listening. */
async function listen(onConnection: (socket: net.Socket) => void): Promise<Stub> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Runs `body` against a stub and always closes it, so a failing test leaves no server behind. */
async function withStub<T>(
  onConnection: (socket: net.Socket) => void,
  body: (port: number) => Promise<T>,
): Promise<T> {
  const stub = await listen(onConnection);
  try {
    return await body(stub.port);
  } finally {
    await stub.close();
  }
}

/** A port nothing listens on: it was free a moment ago and its server is closed. */
async function closedPort(): Promise<number> {
  const stub = await listen(() => undefined);
  const { port } = stub;
  await stub.close();
  return port;
}

const sender = (port: number, host = '127.0.0.1', callTimeoutMs = 1000): SmtpEmailSender =>
  new SmtpEmailSender({ host, port, callTimeoutMs });

/** What a failed send rejects with, so a test cannot pass by not throwing. */
async function rejection(send: Promise<void>): Promise<unknown> {
  try {
    await send;
  } catch (error) {
    return error;
  }
  throw new Error('expected the send to reject, but it resolved');
}

// ---- the options -----------------------------------------------------------------------------

describe('smtpTransportOptions', () => {
  const options = smtpTransportOptions({ host: 'mail.internal', port: 2525, callTimeoutMs: 4321 });

  it.each(['connectionTimeout', 'greetingTimeout', 'socketTimeout'] as const)(
    'sets %s to the call timeout',
    (name) => {
      expect(options[name]).toBe(4321);
    },
  );

  it('points at the host and port it was given', () => {
    expect(options.host).toBe('mail.internal');
    expect(options.port).toBe(2525);
  });

  it('turns nodemailer logging off, and pooling too', () => {
    expect(options.logger).toBe(false);
    expect(options.debug).not.toBe(true);
    expect(options.pool).not.toBe(true);
  });

  it('asks for no TLS upgrade and no certificate rules of its own (plain SMTP, as Mailpit speaks)', () => {
    expect(options.secure).toBe(false);
    expect(options.requireTLS).not.toBe(true);
    expect(options.ignoreTLS).not.toBe(true);
  });
});

// ---- Mailpit ---------------------------------------------------------------------------------

describe('SmtpEmailSender against Mailpit', () => {
  let mailpit: Mailpit;
  let smtp: SmtpEmailSender;

  beforeAll(async () => {
    mailpit = await startMailpit();
    smtp = sender(mailpit.smtpPort, mailpit.smtpHost, 5000);
  });

  afterAll(async () => {
    await mailpit.stop();
  });

  afterEach(async () => {
    await mailpit.setChaos({});
    await mailpit.clear();
  });

  describe('a real send', () => {
    it('arrives once, with the Message-ID, From, To, subject, text and HTML it was given', async () => {
      const sent = message();
      await smtp.send(sent);

      const found = await mailpit.byMessageId(sent.messageId);
      expect(found).toHaveLength(1);
      const [summary] = found;
      const detail = await mailpit.detail(summary?.ID ?? '');
      expect(detail.MessageID).toBe(sent.messageId.slice(1, -1));
      expect(detail.From.Address).toBe(sent.from);
      expect(detail.To.map((to) => to.Address)).toEqual([ADDRESS]);
      expect(detail.Subject).toBe(sent.subject);
      expect(detail.Text.replaceAll('\r\n', '\n').trimEnd()).toBe(sent.text.trimEnd());
      expect(detail.HTML.replaceAll('\r\n', '\n').trimEnd()).toBe(sent.html.trimEnd());

      // the raw header, with its angle brackets, is the one the handler chose
      const headers = await mailpit.headers(detail.ID);
      expect(headers['Message-Id']).toEqual([sent.messageId]);
    });

    it('sends the HTML as an alternative to the text, not instead of it', async () => {
      const sent = message();
      await smtp.send(sent);
      const [summary] = await mailpit.byMessageId(sent.messageId);
      const headers = await mailpit.headers(summary?.ID ?? '');
      expect(headers['Content-Type']?.[0]).toMatch(/^multipart\/alternative/);
    });

    it('arrives twice, with one Message-ID, when the same message is sent twice', async () => {
      const sent = message();
      await smtp.send(sent);
      await smtp.send(sent);

      const found = await mailpit.byMessageId(sent.messageId);
      expect(found).toHaveLength(2);
      expect(new Set(found.map((m) => m.ID)).size).toBe(2);
    });

    it('does not mix up two messages sent one after the other', async () => {
      const first = message({ subject: 'first' });
      const second = message({ subject: 'second', to: 'someone.else@example.org' });
      await smtp.send(first);
      await smtp.send(second);

      const [one] = await mailpit.byMessageId(first.messageId);
      const [two] = await mailpit.byMessageId(second.messageId);
      expect(one?.Subject).toBe('first');
      expect(one?.To.map((to) => to.Address)).toEqual([ADDRESS]);
      expect(two?.Subject).toBe('second');
      expect(two?.To.map((to) => to.Address)).toEqual(['someone.else@example.org']);
    });

    it('resolves with nothing (the contract is that a failure rejects, not that a value returns)', async () => {
      await expect(smtp.send(message())).resolves.toBeUndefined();
    });
  });

  describe('a refusal by the server', () => {
    const TEMPORARY: [string, Chaos, number][] = [
      ['recipient 452', { Recipient: { ErrorCode: 452, Probability: 100 } }, 452],
      ['recipient 450', { Recipient: { ErrorCode: 450, Probability: 100 } }, 450],
      ['sender 421', { Sender: { ErrorCode: 421, Probability: 100 } }, 421],
    ];
    const PERMANENT: [string, Chaos, number][] = [
      ['recipient 550', { Recipient: { ErrorCode: 550, Probability: 100 } }, 550],
      ['recipient 553', { Recipient: { ErrorCode: 553, Probability: 100 } }, 553],
      ['sender 554', { Sender: { ErrorCode: 554, Probability: 100 } }, 554],
    ];

    it.each(TEMPORARY)(
      'a temporary refusal (%s) rejects, is transient and keeps the server’s code',
      async (_label, chaos, code) => {
        await mailpit.setChaos(chaos);
        const sent = message();
        const error = await rejection(smtp.send(sent));

        const classified = classifyEmailError(error);
        expect(classified.kind).toBe('transient');
        expect(classified.smtpCode).toBe(code);
        expect(classified.class).toBe('EENVELOPE');
        expect(classified.text).toContain(String(code));
        expect(await mailpit.byMessageId(sent.messageId)).toEqual([]);
      },
    );

    it.each(PERMANENT)(
      'a permanent refusal (%s) rejects, is permanent and keeps the server’s code',
      async (_label, chaos, code) => {
        await mailpit.setChaos(chaos);
        const sent = message();
        const error = await rejection(smtp.send(sent));

        const classified = classifyEmailError(error);
        expect(classified.kind).toBe('permanent');
        expect(classified.smtpCode).toBe(code);
        expect(classified.class).toBe('EENVELOPE');
        expect(await mailpit.byMessageId(sent.messageId)).toEqual([]);
      },
    );

    it('sends again once the server stops refusing, so the failure came from the server', async () => {
      const sent = message();
      await mailpit.setChaos({ Recipient: { ErrorCode: 452, Probability: 100 } });
      await rejection(smtp.send(sent));
      await mailpit.setChaos({});
      await smtp.send(sent);
      expect(await mailpit.byMessageId(sent.messageId)).toHaveLength(1);
    });
  });

  describe('output', () => {
    it('writes nothing to stdout, stderr or the console, on success or on failure', async () => {
      const spies = [
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
        ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
          vi.spyOn(console, name).mockImplementation(() => undefined),
        ),
      ];
      try {
        await smtp.send(message());
        await mailpit.setChaos({ Recipient: { ErrorCode: 452, Probability: 100 } });
        await rejection(smtp.send(message()));
      } finally {
        const written = spies.flatMap((spy) => spy.mock.calls.map((args) => String(args[0])));
        vi.restoreAllMocks();
        expect(written).toEqual([]);
      }
    });
  });
});

// ---- failures that are not a reply -----------------------------------------------------------

describe('SmtpEmailSender: a server that does not answer as a server should', () => {
  it('a closed port rejects at once and is transient (ESOCKET, no reply code)', async () => {
    const port = await closedPort();
    const started = performance.now();
    const error = await rejection(sender(port).send(message()));
    const classified = classifyEmailError(error);
    expect(classified).toMatchObject({ kind: 'transient', class: 'ESOCKET', smtpCode: null });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('a server that accepts and hangs up is transient (ECONNECTION)', async () => {
    await withStub(
      (socket) => socket.destroy(),
      async (port) => {
        const classified = classifyEmailError(await rejection(sender(port).send(message())));
        expect(classified).toMatchObject({
          kind: 'transient',
          class: 'ECONNECTION',
          smtpCode: null,
        });
      },
    );
  });

  it('a server that greets and then hangs up is transient (ECONNECTION)', async () => {
    await withStub(
      (socket) => {
        socket.write('220 stub ESMTP\r\n');
        socket.once('data', () => socket.destroy());
      },
      async (port) => {
        const classified = classifyEmailError(await rejection(sender(port).send(message())));
        expect(classified).toMatchObject({
          kind: 'transient',
          class: 'ECONNECTION',
          smtpCode: null,
        });
      },
    );
  });

  it(
    'a server that accepts and never greets is cut by the timeout and is transient (ETIMEDOUT)',
    { timeout: 10_000 },
    async () => {
      await withStub(
        () => undefined,
        async (port) => {
          const started = performance.now();
          const error = await rejection(sender(port, '127.0.0.1', 1000).send(message()));
          const elapsed = performance.now() - started;

          expect(classifyEmailError(error)).toMatchObject({
            kind: 'transient',
            class: 'ETIMEDOUT',
            smtpCode: null,
          });
          expect(elapsed).toBeLessThan(2000);
        },
      );
    },
  );

  it(
    'a server that greets and then goes silent is cut by the timeout and is transient (ETIMEDOUT)',
    { timeout: 10_000 },
    async () => {
      await withStub(
        (socket) => socket.write('220 stub ESMTP\r\n'),
        async (port) => {
          const started = performance.now();
          const error = await rejection(sender(port, '127.0.0.1', 1000).send(message()));
          const elapsed = performance.now() - started;

          expect(classifyEmailError(error)).toMatchObject({
            kind: 'transient',
            class: 'ETIMEDOUT',
            smtpCode: null,
          });
          expect(elapsed).toBeLessThan(2000);
        },
      );
    },
  );

  it('the call timeout is the one it was given, not a fixed one', { timeout: 10_000 }, async () => {
    await withStub(
      () => undefined,
      async (port) => {
        const started = performance.now();
        await rejection(sender(port, '127.0.0.1', 300).send(message()));
        expect(performance.now() - started).toBeLessThan(1000);
      },
    );
  });

  it('a reply that echoes the recipient leaves no address in what is stored once classified', async () => {
    // A real server quotes the address it refused; Mailpit's chaos reply does not.
    await withStub(
      (socket) => {
        socket.write('220 stub ESMTP\r\n');
        let buffered = '';
        socket.on('data', (chunk) => {
          buffered += String(chunk);
          for (let end = buffered.indexOf('\r\n'); end >= 0; end = buffered.indexOf('\r\n')) {
            const line = buffered.slice(0, end);
            buffered = buffered.slice(end + 2);
            const rcpt = /^RCPT TO:<(.*)>/i.exec(line);
            if (rcpt) socket.write(`550 5.1.1 <${rcpt[1] ?? ''}>: Recipient address rejected\r\n`);
            else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
            else if (/^EHLO/i.test(line)) socket.write('250 stub\r\n');
            else socket.write('250 ok\r\n');
          }
        });
      },
      async (port) => {
        const error = await rejection(sender(port).send(message()));

        // the raw error does carry the address: that is why the classifier redacts
        expect((error as { response?: string }).response).toContain(ADDRESS);

        const classified = classifyEmailError(error);
        expect(classified.kind).toBe('permanent');
        expect(classified.smtpCode).toBe(550);
        expect(classified.text).toBe('550 5.1.1 <[recipient]>: Recipient address rejected');
        expect(JSON.stringify(classified)).not.toContain('customer');
        expect(JSON.stringify(classified)).not.toContain('example.com');
      },
    );
  });
});
