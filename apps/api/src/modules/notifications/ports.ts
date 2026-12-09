// The email port (design section 5): the one thing the confirmation handler knows about sending.
// `SmtpEmailSender` is the shipped implementation (nodemailer to Mailpit locally) and
// `FakeEmailSender` the one tests use, injected through the worker's `HandlerContext`.

export type EmailMessage = {
  /** The envelope recipient and the `To` header: the address stored on the notification. */
  to: string;
  from: string;
  /** The `Message-ID` header, with its angle brackets: `<order-confirmation-{orderId}@orders.local>`. */
  messageId: string;
  subject: string;
  text: string;
  html: string;
};

export type EmailSender = {
  /**
   * Sends the message. A send that does not succeed rejects, and the handler classifies the error
   * with `classifyEmailError`. A send is not deduplicated here: the same message sent twice
   * arrives twice, and what stops that is the handler's guard on the notification row.
   */
  send(message: EmailMessage): Promise<void>;
};
