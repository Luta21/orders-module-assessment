import { createTransport } from 'nodemailer';
import type { SMTPTransportOptions } from 'nodemailer/lib/smtp-transport';
import type { EmailMessage, EmailSender } from './ports.ts';

export type SmtpSenderOptions = {
  host: string;
  port: number;
  /** The most any one step may wait: connecting, the server's greeting, and each later reply. */
  callTimeoutMs: number;
};

/**
 * The nodemailer transport options, kept in one pure function so they can be read and tested
 * without opening a socket. Plain SMTP with no pooling: the worker sends one email at a time per
 * job and Mailpit speaks no TLS (a production relay would, which is a documented production item,
 * so nothing here requires or forbids a STARTTLS upgrade: nodemailer uses it when the server offers
 * it). Logging is off, because nodemailer's own log lines carry the whole SMTP dialogue, and the
 * dialogue holds the address (design section 8). The three timeouts are all the call timeout, so a
 * server that accepts a connection and then says nothing ends the call instead of holding a job
 * (design section 10).
 */
export function smtpTransportOptions(options: SmtpSenderOptions): SMTPTransportOptions {
  return {
    host: options.host,
    port: options.port,
    secure: false,
    pool: false,
    logger: false,
    debug: false,
    connectionTimeout: options.callTimeoutMs,
    greetingTimeout: options.callTimeoutMs,
    socketTimeout: options.callTimeoutMs,
  };
}

/**
 * Sends through an SMTP server. It sends the message's `Message-ID` header exactly as given, does
 * not deduplicate (the same message sent twice arrives twice; the handler's guard on the
 * notification row is what stops that) and never logs: a failure is the rejection, and the caller
 * classifies it.
 */
export class SmtpEmailSender implements EmailSender {
  readonly #transport: ReturnType<typeof createTransport>;

  constructor(options: SmtpSenderOptions) {
    this.#transport = createTransport(smtpTransportOptions(options));
  }

  async send(message: EmailMessage): Promise<void> {
    await this.#transport.sendMail({
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      messageId: message.messageId,
    });
  }
}
