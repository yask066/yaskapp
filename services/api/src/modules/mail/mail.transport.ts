import nodemailer from 'nodemailer';

import { env } from '../../config/env.js';

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type MailSender = {
  send(message: MailMessage): Promise<void>;
};

export type SmtpTransportConfig = {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
};

export function createSmtpMailSender(config: SmtpTransportConfig): MailSender {
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass ?? '' } : undefined,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000
  });

  return {
    async send(message) {
      await transporter.sendMail({
        from: config.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html
      });
    }
  };
}

export function createLogMailSender(sink: (line: string) => void = (line) => console.info(line)): MailSender {
  return {
    async send(message) {
      sink(`[mail:log] subject="${message.subject}"\n${message.text}`);
    }
  };
}

export function createNoopMailSender(): MailSender {
  return {
    async send() {
      // Intentionally no-op in test or explicitly disabled mail environments.
    }
  };
}

let cachedDefaultSender: MailSender | undefined;

export function getDefaultMailSender(): MailSender {
  if (cachedDefaultSender) return cachedDefaultSender;

  const transport = env.MAIL_TRANSPORT ?? (env.NODE_ENV === 'test' ? 'noop' : 'log');

  if (transport === 'smtp') {
    if (!env.SMTP_HOST) {
      throw new Error('SMTP_HOST is required when MAIL_TRANSPORT is smtp.');
    }
    cachedDefaultSender = createSmtpMailSender({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from: env.MAIL_FROM
    });
    return cachedDefaultSender;
  }

  if (transport === 'log') {
    cachedDefaultSender = createLogMailSender();
    return cachedDefaultSender;
  }

  cachedDefaultSender = createNoopMailSender();
  return cachedDefaultSender;
}
