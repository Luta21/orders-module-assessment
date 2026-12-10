import { describe, expect, it } from 'vitest';
import { classifyEmailError, redactAddresses } from './classify.ts';

// U8 (design section 13): email error classification. A reply of 5xx is permanent (the notification
// is `dead` at once); everything else is retried, including an error nobody classified, so a bug in
// the handler ends in the dead-letter queue and is never lost. What is stored of the reply has no
// address in it (design section 8): addresses are replaced by `[recipient]` first, then the text is
// cut, so an address cut in half by the limit can never leave a fragment.

/** What nodemailer throws for a refused command: an `Error` with `code`, `response`, `responseCode`. */
function smtpError(responseCode: unknown, response: string, code = 'EENVELOPE'): Error {
  return Object.assign(new Error(`Command failed: ${response}`), { code, response, responseCode });
}

describe('classifyEmailError: transient or permanent by the reply code', () => {
  it.each([421, 450, 451, 452])('treats a reply of %i as transient and keeps the code', (code) => {
    const result = classifyEmailError(smtpError(code, `${String(code)} try again later`));
    expect(result.kind).toBe('transient');
    expect(result.smtpCode).toBe(code);
    expect(result.class).toBe('EENVELOPE');
  });

  it.each([500, 550, 553, 554, 599])(
    'treats a reply of %i as permanent and keeps the code',
    (code) => {
      const result = classifyEmailError(smtpError(code, `${String(code)} refused`));
      expect(result.kind).toBe('permanent');
      expect(result.smtpCode).toBe(code);
    },
  );

  it.each([499, 100, 250, 399])(
    'treats a reply of %i as transient (only 5xx is permanent)',
    (code) => {
      const result = classifyEmailError(smtpError(code, `${String(code)} odd`));
      expect(result.kind).toBe('transient');
      expect(result.smtpCode).toBe(code);
    },
  );

  it.each(['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED'])(
    'treats %s without a reply code as transient with no code',
    (code) => {
      const error = Object.assign(new Error('connect failed'), { code });
      expect(classifyEmailError(error)).toEqual({
        kind: 'transient',
        class: code,
        smtpCode: null,
        text: 'connect failed',
      });
    },
  );

  it('treats an unclassified error as transient, under its own name', () => {
    expect(classifyEmailError(new TypeError('x is not a function'))).toEqual({
      kind: 'transient',
      class: 'TypeError',
      smtpCode: null,
      text: 'x is not a function',
    });
  });

  it.each([['boom'], [42], [null], [undefined], [{}], [['list']]])(
    'treats a thrown %j as transient with the class Error and no text',
    (thrown) => {
      expect(classifyEmailError(thrown)).toEqual({
        kind: 'transient',
        class: 'Error',
        smtpCode: null,
        text: '',
      });
    },
  );
});

describe('classifyEmailError: what counts as a reply code', () => {
  it.each([99, 600, 4.5, 550.5, -550, Number.NaN, Infinity, '550', null, undefined, true])(
    'ignores a responseCode of %j',
    (responseCode) => {
      const result = classifyEmailError(smtpError(responseCode, 'something'));
      expect(result.smtpCode).toBeNull();
      expect(result.kind).toBe('transient');
    },
  );

  it('accepts the whole range from 100 to 599', () => {
    expect(classifyEmailError(smtpError(100, 'x')).smtpCode).toBe(100);
    expect(classifyEmailError(smtpError(599, 'x')).smtpCode).toBe(599);
  });

  it('does not let a code outside the range make a refusal permanent', () => {
    expect(classifyEmailError(smtpError(600, '600 nope')).kind).toBe('transient');
    expect(classifyEmailError(smtpError(99, '99 nope')).kind).toBe('transient');
  });
});

describe('classifyEmailError: the class', () => {
  it('prefers the string code over the name', () => {
    const error = Object.assign(new TypeError('x'), { code: 'EAUTH' });
    expect(classifyEmailError(error).class).toBe('EAUTH');
  });

  it('falls back to the name when the code is missing, empty or not a string', () => {
    expect(classifyEmailError(new RangeError('x')).class).toBe('RangeError');
    expect(classifyEmailError(Object.assign(new RangeError('x'), { code: '' })).class).toBe(
      'RangeError',
    );
    expect(classifyEmailError(Object.assign(new RangeError('x'), { code: 7 })).class).toBe(
      'RangeError',
    );
  });

  it('falls back to Error when there is neither a code nor a name', () => {
    expect(classifyEmailError({ message: 'plain object' }).class).toBe('Error');
    expect(classifyEmailError({ name: '', message: 'x' }).class).toBe('Error');
    expect(classifyEmailError({ name: 3, message: 'x' }).class).toBe('Error');
  });
});

describe('classifyEmailError: the text', () => {
  it('uses the reply, then the message, then nothing', () => {
    expect(
      classifyEmailError(Object.assign(new Error('the message'), { response: '554 the reply' }))
        .text,
    ).toBe('554 the reply');
    expect(classifyEmailError(new Error('the message')).text).toBe('the message');
    expect(classifyEmailError(Object.assign(new Error('the message'), { response: '' })).text).toBe(
      'the message',
    );
    expect(classifyEmailError(Object.assign(new Error(''), { response: 7 })).text).toBe('');
    expect(classifyEmailError({ code: 'ESOCKET' }).text).toBe('');
  });

  it('removes an address from the reply, in the angle-bracket form', () => {
    const result = classifyEmailError(
      smtpError(550, '550 5.1.1 <bob@example.com>: Recipient address rejected'),
    );
    expect(result.text).not.toContain('bob');
    expect(result.text).not.toContain('example.com');
    expect(result.text).not.toContain('@');
    expect(result.text).toBe('550 5.1.1 <[recipient]>: Recipient address rejected');
  });

  it('removes an address from the message when there is no reply', () => {
    const error = new Error("Can't send mail - all recipients were rejected: <bob@example.com>");
    error.name = 'Error';
    const result = classifyEmailError(error);
    expect(result.text).not.toContain('bob');
    expect(result.text).toBe("Can't send mail - all recipients were rejected: <[recipient]>");
  });

  it('removes two addresses, a display-name form and an upper-case address', () => {
    const reply =
      '550 rejected: alice@example.com and "Bob Smith" <bob.smith@Example.COM>, CAROL@EXAMPLE.ORG';
    const { text } = classifyEmailError(smtpError(550, reply));
    for (const leaked of [
      'alice',
      'bob.smith',
      'carol',
      'CAROL',
      'example',
      'Example',
      'EXAMPLE',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(text.match(/\[recipient\]/g)).toHaveLength(3);
  });

  it('removes an address that has a control character inside it', () => {
    const { text } = classifyEmailError(smtpError(550, '550 rcpt bob\u0000@example.com rejected'));
    expect(text).toBe('550 rcpt [recipient] rejected');
  });

  it('cuts a reply of 300 characters to exactly 200', () => {
    const { text } = classifyEmailError(smtpError(451, `451 ${'y'.repeat(296)}`));
    expect(text).toHaveLength(200);
    expect(text).toBe(`451 ${'y'.repeat(196)}`);
  });

  it('keeps a reply of exactly 200 characters whole', () => {
    const reply = 'z'.repeat(200);
    expect(classifyEmailError(smtpError(451, reply)).text).toBe(reply);
  });

  it('redacts before it cuts, so an address that starts at 190 leaves no fragment', () => {
    // 190 characters of filler, then an address whose local part runs past the cut at 200:
    // cutting first would leave "jonathan.s" with no "@" for the redaction to find.
    const reply = `${'x'.repeat(189)} jonathan.smithson@example.com and more`;
    expect(reply.indexOf('jonathan')).toBe(190);
    const { text } = classifyEmailError(smtpError(450, reply));
    expect(text).toHaveLength(200);
    expect(text).not.toContain('jonathan');
    expect(text).not.toContain('jon');
    expect(text.startsWith(`${'x'.repeat(189)} [recipient`)).toBe(true);
  });

  it('puts the marker, not the address length, against the limit', () => {
    // a very long address becomes eleven characters, so what follows it is kept
    const address = `${'a'.repeat(150)}@${'b'.repeat(100)}.example`;
    const { text } = classifyEmailError(smtpError(450, `450 <${address}> is not available`));
    expect(text).toBe('450 <[recipient]> is not available');
  });

  it('replaces line breaks and other control characters with a space', () => {
    expect(classifyEmailError(smtpError(550, '550 first\r\n550 second')).text).toBe(
      '550 first 550 second',
    );
    expect(classifyEmailError(smtpError(550, 'a\u0000b\u0007c\u007fd')).text).toBe('a b c d');
    expect(classifyEmailError(smtpError(550, 'tab\there')).text).toBe('tab here');
  });

  it.each([
    ['a character in the middle of the range', '\u{1F600}'],
    ['the first high surrogate, U+10000', '\u{10000}'],
    ['the last high surrogate, U+10FFFF', '\u{10FFFF}'],
  ])('never cuts a surrogate pair in half: %s', (_label, character) => {
    const split = classifyEmailError(smtpError(450, `${'x'.repeat(199)}${character} tail`)).text;
    expect(split).toBe('x'.repeat(199));
    expect(split.isWellFormed()).toBe(true);

    const whole = classifyEmailError(smtpError(450, `${'x'.repeat(198)}${character} tail`)).text;
    expect(whole).toBe(`${'x'.repeat(198)}${character}`);
  });

  it('never stores a lone surrogate', () => {
    const lone = classifyEmailError(smtpError(450, 'before \ud83d after')).text;
    expect(lone.isWellFormed()).toBe(true);
    expect(lone).toBe('before \ufffd after');
  });

  it('reads properties only from an object, not from a thrown function', () => {
    function named() {
      return undefined;
    }
    expect(classifyEmailError(named).class).toBe('Error');
  });
});

describe('redactAddresses', () => {
  it.each([
    ['bob@example.com', '[recipient]'],
    ['<bob@example.com>', '<[recipient]>'],
    ['Bob Smith <bob@example.com>', 'Bob Smith <[recipient]>'],
    ['"Bob Smith" <bob@example.com>', '"Bob Smith" <[recipient]>'],
    ['BOB@EXAMPLE.COM', '[recipient]'],
    ['Bob@Example.Com', '[recipient]'],
    ['(bob@example.com)', '([recipient])'],
    ['bob@example.com,carol@example.org', '[recipient],[recipient]'],
    ['bob@example.com;carol@example.org', '[recipient];[recipient]'],
    ['a@b.c d@e.f', '[recipient] [recipient]'],
    ["o'brien@example.com", '[recipient]'],
    ['bob+news@mail.example.co.uk', '[recipient]'],
    ['bob@bücher.example', '[recipient]'],
    ['<bob@example.com>: rejected\r\nnext line', '<[recipient]>: rejected\r\nnext line'],
    // A server may quote the address it refuses: in double or single quotes, or in square brackets.
    ['"bob@example.com"', '[recipient]'],
    ["'bob@example.com'", '[recipient]'],
    ['[bob@example.com]', '[recipient]'],
    ['rcpt="bob@example.com"', '[recipient]'],
    ["rcpt='bob@example.com'", '[recipient]'],
    ['rcpt=[bob@example.com]', '[recipient]'],
    ['550 user "bob@example.com" unknown', '550 user [recipient] unknown'],
  ])('turns %j into %j', (input, expected) => {
    expect(redactAddresses(input)).toBe(expected);
  });

  it('over-redacts: anything that looks like part of an address goes too', () => {
    expect(redactAddresses('rcpt=bob@example.com.')).toBe('[recipient]');
    expect(redactAddresses('mailto:bob@example.com')).toBe('[recipient]');
    expect(redactAddresses('user@ and @example.com')).toBe('[recipient] and [recipient]');
  });

  it('leaves text without an @ exactly as it was', () => {
    for (const text of ['', 'Mailbox full', '550 5.7.1 relay denied', '  spaced   out  ']) {
      expect(redactAddresses(text)).toBe(text);
    }
  });

  it('is idempotent', () => {
    const once = redactAddresses('bob@example.com and <carol@example.org>');
    expect(redactAddresses(once)).toBe(once);
  });

  it('is linear on a long run with no @', () => {
    const started = performance.now();
    redactAddresses('a'.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
