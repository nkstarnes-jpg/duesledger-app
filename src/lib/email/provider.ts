// Email sending — the provider seam.
//
// DuesLedger emails are transactional and plain: a question arrived,
// the board answered, the board is asking. They are queued in the
// email_outbox table by the database (same transaction as the event)
// and drained by lib/email/send through whatever provider this module
// hands back.
//
// Today the one provider is Resend (a plain REST call — no SDK, so
// no new dependency). The interface exists so the provider can be
// swapped without touching the queue, the drain, or a single caller:
// implement EmailProvider and return it from getEmailProvider().
//
// Nothing in this module throws at import time. When RESEND_API_KEY
// is not configured, emailSendingReady() is false, the drain is a
// no-op, rows wait in 'queued', and the app says so honestly (the
// Ask-the-board door stays closed to owners — its helper text
// promises email replies, and the door does not open until the
// promise is true).

export interface EmailMessage {
  to: string;
  toName?: string | null;
  subject: string;
  text: string;
}

export interface EmailSendResult {
  providerId: string | null;
}

export interface EmailProvider {
  name: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

/** True when a provider is configured and the drain can really send. */
export function emailSendingReady(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

function fromAddress(): string {
  // The sending identity. The domain (duesledger.com) is verified
  // with the provider before this can deliver — until then sends
  // fail at the provider and the drain records the error on the row.
  return (
    process.env.EMAIL_FROM ?? "DuesLedger <notifications@duesledger.com>"
  );
}

class ResendProvider implements EmailProvider {
  name = "resend";

  constructor(private readonly apiKey: string) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: message.toName
          ? [`${message.toName} <${message.to}>`]
          : [message.to],
        subject: message.subject,
        text: message.text,
        reply_to: "support@duesledger.com",
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `Resend answered ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      );
    }

    const data = (await response.json().catch(() => null)) as {
      id?: string;
    } | null;
    return { providerId: data?.id ?? null };
  }
}

/** The configured provider, or null when email is not set up yet. */
export function getEmailProvider(): EmailProvider | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  return new ResendProvider(key);
}
