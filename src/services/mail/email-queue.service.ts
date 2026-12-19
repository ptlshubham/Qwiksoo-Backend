// App emails go out through here: the API only adds a job and the worker sends it, with retries.
// A test email from the portal still uses sendMail directly, because the admin waits for the answer.
import { UnrecoverableError, type Job } from "bullmq";
import { env } from "../../config/env";
import { decryptSecret, encryptSecret } from "../auth/two-factor.service";
import { addJob } from "../queue/queue.service";
import { activeTemplate, renderTemplate, sendTemplateEmail, type EmailTemplateName, type TemplateVars } from "./email-template.service";
import { mailConnection } from "./mail.service";

interface EmailJob {
  /** The address and variables, encrypted: they can hold a reset code or an invite link. */
  sealed: string;
  expiresAt?: number;
}

interface EmailOptions {
  /** How long the code or link in it works. After that it is not sent any more. */
  validForSeconds?: number;
  /** Someone is waiting for it, so it goes before the others. */
  urgent?: boolean;
}

/** BullMQ takes jobs without a priority first. */
const NORMAL_PRIORITY = 10;

/** Throws when the email can't be sent at all (no template, email not set up). Later problems are retried by the worker. */
export async function queueTemplateEmail<N extends EmailTemplateName>(name: N, to: string, vars: TemplateVars<N>, options: EmailOptions = {}): Promise<void> {
  const content = await activeTemplate(name);
  if (!content) return;
  renderTemplate(name, content, vars);
  await mailConnection();

  const { validForSeconds, urgent } = options;
  const data: EmailJob = {
    sealed: encryptSecret(JSON.stringify({ to, vars })),
    expiresAt: validForSeconds && Date.now() + validForSeconds * 1000,
  };
  await addJob("email", name, data, { priority: urgent ? undefined : NORMAL_PRIORITY });
}

export async function runEmailJob(job: Job<EmailJob>): Promise<void> {
  const { sealed, expiresAt } = job.data;
  if (expiresAt && Date.now() > expiresAt) throw new UnrecoverableError("Not sent: the code or link in it has expired.");
  const opened = decryptSecret(sealed);
  if (!opened) throw new UnrecoverableError("Not sent: its data can't be read with this TWO_FACTOR_KEY.");

  const { to, vars } = JSON.parse(opened) as { to: string; vars: TemplateVars<EmailTemplateName> };
  try {
    const { delivered } = await sendTemplateEmail(job.name as EmailTemplateName, to, vars);
    if (!delivered && env.NODE_ENV !== "development") throw new Error("The email was not delivered.");
  } catch (error) {
    const { code, responseCode = 0 } = error as { code?: string; responseCode?: number };
    // The mail server refused the address for good, so another try gets the same answer.
    if (code === "EENVELOPE" && responseCode >= 500) throw new UnrecoverableError(`The mail server refused this address (${responseCode}).`);
    throw error;
  }
}
