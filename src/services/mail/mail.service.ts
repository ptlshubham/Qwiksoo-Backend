// EDIT ONLY TO: change how a message is sent. SMTP comes from the email integration in use,
// or from the connection the caller passes (a test email).
import nodemailer from "nodemailer";
import { env } from "../../config/env";
import { ApiError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import { getActiveIntegration, type ActiveIntegration } from "../integrations/integration.service";

export interface MailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
  /** A saved SMTP connection to send through. Left out: the one in use. */
  connection?: Pick<ActiveIntegration, "values" | "secrets">;
}

export interface MailResult {
  delivered: boolean;
  messageId: string | null;
}

const DEFAULT_FROM = "Qwiksoo <no-reply@qwiksoo.com>";

/** The email integration in use. Without one: null in development, 503 elsewhere. */
export async function mailConnection(): Promise<ActiveIntegration | null> {
  const active = await getActiveIntegration("email");
  if (!active && env.NODE_ENV !== "development") throw new ApiError(503, "Email is not set up yet. Please try again later.", "MAIL_NOT_CONFIGURED");
  return active;
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  const connection = message.connection ?? (await mailConnection());
  if (!connection) {
    logger.info("[mail] sent successfully (development: no email integration, not delivered)", { subject: message.subject });
    return { delivered: false, messageId: null };
  }

  const { host, port, username, encryption, fromName, fromEmail } = connection.values;
  const transport = nodemailer.createTransport({
    host,
    port: Number(port),
    secure: encryption === "ssl",
    auth: username ? { user: username, pass: connection.secrets.password } : undefined,
  });
  const from = message.from ?? (fromEmail ? (fromName ? `${fromName} <${fromEmail}>` : fromEmail) : DEFAULT_FROM);
  const info = await transport.sendMail({
    from,
    to: message.to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    replyTo: message.replyTo,
  });

  logger.info("[mail] sent", { subject: message.subject, messageId: info.messageId });
  return { delivered: true, messageId: info.messageId };
}
