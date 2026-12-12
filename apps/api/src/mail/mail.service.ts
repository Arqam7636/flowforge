import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
}

/**
 * Transactional email (password reset, invitations). Development uses the Mailpit sink; tests
 * capture messages in memory; production requires SMTP_URL (enforced by config validation).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transport: Transporter | null;
  /** Populated only when FLOWFORGE_ENV=test, so integration tests can read reset links. */
  readonly captured: OutgoingMail[] = [];

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.transport = config.SMTP_URL ? nodemailer.createTransport(config.SMTP_URL) : null;
  }

  async send(mail: OutgoingMail): Promise<void> {
    if (this.config.FLOWFORGE_ENV === 'test') {
      this.captured.push(mail);
      return;
    }
    if (!this.transport) {
      this.logger.warn(
        { to: mail.to, subject: mail.subject },
        'SMTP_URL not configured; email not sent',
      );
      return;
    }
    try {
      await this.transport.sendMail({ from: this.config.SMTP_FROM, ...mail });
    } catch (err) {
      // Delivery failures must not change API responses (that would enable enumeration).
      this.logger.error(
        { subject: mail.subject, err: (err as Error).message },
        'email delivery failed',
      );
    }
  }
}
