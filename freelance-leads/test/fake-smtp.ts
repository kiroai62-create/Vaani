// Scripted in-memory SMTP server implementing the cloudflare:sockets Socket shape.
import type { SocketLike } from '../src/email/smtp.ts';

export interface FakeSmtpOptions {
  rcptCode?: number;
  authCode?: number;
  offerStartTls?: boolean;
}

export function fakeSmtp(opts: FakeSmtpOptions = {}) {
  const log: { connects: { hostname: string; port: number; secureTransport: string }[]; commands: string[]; data: string[]; tlsUpgraded: boolean } = { connects: [], commands: [], data: [], tlsUpgraded: false };

  function makeSocket(): SocketLike {
    let push!: (s: string) => void;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (s: string) => controller.enqueue(new TextEncoder().encode(s));
      },
    });
    let buf = '';
    let inData = false;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        buf += new TextDecoder().decode(chunk);
        for (;;) {
          if (inData) {
            const end = buf.indexOf('\r\n.\r\n');
            if (end < 0) return;
            log.data.push(buf.slice(0, end));
            buf = buf.slice(end + 5);
            inData = false;
            push('250 2.0.0 queued as ABC123\r\n');
            continue;
          }
          const i = buf.indexOf('\r\n');
          if (i < 0) return;
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          log.commands.push(line.startsWith('AUTH PLAIN') ? 'AUTH PLAIN [redacted]' : line);
          const cmd = line.split(' ')[0].toUpperCase();
          if (cmd === 'EHLO') push(`250-smtp.test\r\n250-AUTH PLAIN LOGIN\r\n${opts.offerStartTls ? '250-STARTTLS\r\n' : ''}250 SIZE 1000000\r\n`);
          else if (cmd === 'STARTTLS') push('220 ready\r\n');
          else if (cmd === 'AUTH') push(`${opts.authCode ?? 235} auth\r\n`);
          else if (cmd === 'MAIL') push('250 ok\r\n');
          else if (cmd === 'RCPT') push(`${opts.rcptCode ?? 250} rcpt\r\n`);
          else if (cmd === 'DATA') {
            push('354 go\r\n');
            inData = true;
          } else if (cmd === 'QUIT') push('221 bye\r\n');
          else push('500 unknown\r\n');
        }
      },
    });
    const sock: SocketLike = {
      readable,
      writable,
      opened: Promise.resolve(),
      close: () => undefined,
      startTls: () => {
        log.tlsUpgraded = true;
        return makeSocket();
      },
    };
    return sock;
  }

  // A fresh connection starts with a 220 greeting; a STARTTLS-upgraded socket does not.
  const connect = (addr: { hostname: string; port: number }, o: { secureTransport: string }): SocketLike => {
    log.connects.push({ ...addr, secureTransport: o.secureTransport });
    const inner = makeSocket();
    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('220 smtp.test ESMTP\r\n'));
        const r = inner.readable.getReader();
        for (;;) {
          const { value, done } = await r.read();
          if (done) break;
          controller.enqueue(value);
        }
      },
    });
    return { ...inner, readable };
  };
  return { connect, log };
}
