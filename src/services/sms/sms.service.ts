// EDIT ONLY TO: change how an SMS is sent. The provider is the SMS integration in use (MSG91 or
// SMSforyou), set up under System › Integrations. Handlers make and check the code themselves.
import axios from "axios";
import { env } from "../../config/env";
import { ApiError, ValidationError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import { getActiveIntegration, type ActiveIntegration } from "../integrations/integration.service";

export interface SmsResult {
  delivered: boolean;
}

const TIMEOUT_MS = 10_000;
const NOT_SENT = () => new ApiError(503, "We couldn't send the code. Please try again in a minute.", "SMS_NOT_SENT");

/** 10 digits get India's 91 in front; anything else must already have its country code. */
function toMsisdn(mobile: string): string {
  const digits = mobile.replace(/\D/g, "");
  const full = digits.length === 10 ? `91${digits}` : digits;
  if (!/^\d{11,15}$/.test(full)) throw new ValidationError("Enter a valid mobile number.", "mobile");
  return full;
}

// MSG91 sends with its own approved OTP template. It answers "success" once it has queued the
// message, even for a bad key, so delivery problems show only in the MSG91 reports.
async function viaMsg91(config: ActiveIntegration, to: string, code: string): Promise<boolean> {
  const res = await axios
    .post("https://control.msg91.com/api/v5/otp", undefined, {
      params: { template_id: config.values.otpTemplateId, mobile: to, otp: code },
      headers: { authkey: config.secrets.authKey },
      timeout: TIMEOUT_MS,
      validateStatus: () => true,
    })
    .catch(() => null);
  const ok = res?.status === 200 && (res.data as { type?: string } | undefined)?.type === "success";
  if (!ok) logger.warn("[sms] msg91 refused", { status: res?.status ?? "network" });
  return ok;
}

// SMSforyou: the admin's send link, with every {placeholder} filled in.
async function viaSmsForYou(config: ActiveIntegration, to: string, code: string): Promise<boolean> {
  const fill: Record<string, string> = {
    mobile: to,
    message: config.values.otpMessage.replaceAll("{code}", code),
    apiKey: config.secrets.apiKey,
    senderId: config.values.senderId,
    templateId: config.values.templateId ?? "",
  };
  const url = config.values.apiUrl.replace(/\{(mobile|message|apiKey|senderId|templateId)\}/g, (_m, key: string) => encodeURIComponent(fill[key]));
  const res = await axios.get(url, { timeout: TIMEOUT_MS, responseType: "text", validateStatus: () => true }).catch(() => null);
  const ok = !!res && res.status >= 200 && res.status < 300;
  if (!ok) logger.warn("[sms] smsforyou refused", { status: res?.status ?? "network" });
  return ok;
}

/** Sends a verification code by SMS. Throws 503 when SMS isn't set up or the provider refuses. */
export async function sendOtpSms(mobile: string, code: string): Promise<SmsResult> {
  const to = toMsisdn(mobile);
  const config = await getActiveIntegration("sms");
  if (!config) {
    if (env.NODE_ENV === "development") {
      logger.info("[sms] development only - no SMS integration, code not sent", { code });
      return { delivered: false };
    }
    throw new ApiError(503, "Text messages are not set up yet. Please try again later.", "SMS_NOT_CONFIGURED");
  }

  const sent = config.provider === "msg91" ? await viaMsg91(config, to, code) : await viaSmsForYou(config, to, code);
  if (!sent) throw NOT_SENT();
  logger.info("[sms] code sent", { provider: config.provider });
  return { delivered: true };
}
