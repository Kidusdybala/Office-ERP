import { connect, type Socket } from 'cloudflare:sockets';

export type SmtpConfig = {
  host: string;
  port: number;
  username: string;
  password: string;
  fromAddress: string;
  fromName: string;
  ehloDomain: string;
};

class SmtpConnection {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private pending = '';
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();

  constructor(private socket: Socket) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async readReply(): Promise<string[]> {
    const lines: string[] = [];
    let code = '';
    while (true) {
      const end = this.pending.indexOf('\r\n');
      if (end < 0) {
        const { value, done } = await this.reader.read();
        if (done) throw new Error('SMTP server closed the connection.');
        this.pending += this.decoder.decode(value, { stream: true });
        continue;
      }
      const line = this.pending.slice(0, end);
      this.pending = this.pending.slice(end + 2);
      const match = line.match(/^(\d{3})([ -])/);
      if (!match) throw new Error('SMTP server returned an invalid response.');
      if (!code) code = match[1];
      if (match[1] !== code) throw new Error('SMTP server returned an inconsistent response.');
      lines.push(line);
      if (match[2] === ' ') return lines;
    }
  }

  async command(command: string, allowedCodes: number[]): Promise<string[]> {
    await this.writer.write(this.encoder.encode(`${command}\r\n`));
    const lines = await this.readReply();
    if (!allowedCodes.includes(Number(lines[0].slice(0, 3)))) throw new Error('SMTP command was rejected.');
    return lines;
  }

  async writeData(value: string): Promise<void> {
    await this.writer.write(this.encoder.encode(value));
  }

  async upgradeTls(): Promise<void> {
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = this.socket.startTls();
    await this.socket.opened;
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.pending = '';
  }

  async close(): Promise<void> {
    this.reader.releaseLock();
    this.writer.releaseLock();
    await this.socket.close().catch(() => undefined);
  }
}

function base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function base64Lines(value: string): string {
  return base64(value).match(/.{1,76}/g)?.join('\r\n') ?? '';
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

export async function sendPasswordResetEmail(config: SmtpConfig, recipient: string, resetUrl: string): Promise<void> {
  if (![465, 587].includes(config.port)) throw new Error('SMTP_PORT must be 465 or 587.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.fromAddress) || /[\r\n<>]/.test(config.fromAddress)) {
    throw new Error('SMTP_FROM_ADDRESS is invalid.');
  }
  if (/[\r\n]/.test(config.host + config.username + config.fromName + config.ehloDomain)) throw new Error('Invalid SMTP configuration.');

  const socket = connect({ hostname: config.host, port: config.port }, {
    secureTransport: config.port === 465 ? 'on' : 'starttls',
  });
  await socket.opened;
  const smtp = new SmtpConnection(socket);
  try {
    const greeting = await smtp.readReply();
    if (!greeting[0].startsWith('220 ')) throw new Error('SMTP server rejected the connection.');
    await smtp.command(`EHLO ${config.ehloDomain}`, [250]);
    if (config.port === 587) {
      await smtp.command('STARTTLS', [220]);
      await smtp.upgradeTls();
      await smtp.command(`EHLO ${config.ehloDomain}`, [250]);
    }
    await smtp.command('AUTH LOGIN', [334]);
    await smtp.command(base64(config.username), [334]);
    await smtp.command(base64(config.password), [235]);
    await smtp.command(`MAIL FROM:<${config.fromAddress}>`, [250]);
    await smtp.command(`RCPT TO:<${recipient}>`, [250, 251]);
    await smtp.command('DATA', [354]);

    const boundary = `irack-${crypto.randomUUID()}`;
    const text = `We received a request to reset the password for your IRack Workforce account.\n\nOpen this link to choose a new password:\n${resetUrl}\n\nThis link expires in 30 minutes. If you did not request a reset, you can ignore this email.`;
    const htmlUrl = escapeHtml(resetUrl);
    const html = `<p>We received a request to reset the password for your IRack Workforce account.</p><p><a href="${htmlUrl}">Choose a new password</a></p><p>This link expires in 30 minutes. If you did not request a reset, you can ignore this email.</p>`;
    const message = [
      `From: "${config.fromName.replaceAll('"', '')}" <${config.fromAddress}>`,
      `To: <${recipient}>`,
      'Subject: Reset your IRack Workforce password',
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(text),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(html),
      `--${boundary}--`,
      '',
    ].join('\r\n').replace(/(^|\r\n)\./g, '$1..');
    await smtp.writeData(`${message}\r\n.\r\n`);
    const accepted = await smtp.readReply();
    if (!accepted[0].startsWith('250 ')) throw new Error('SMTP server did not accept the email.');
    await smtp.command('QUIT', [221]);
  } finally {
    await smtp.close();
  }
}
