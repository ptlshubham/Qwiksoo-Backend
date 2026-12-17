import { z } from "zod";
import { emailSchema } from "../common.validation";

/** Shared by company and platform sign-in. captchaToken is read by requireCaptcha before this runs. */
export const loginBodySchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Required").max(200),
});

export type LoginBody = z.infer<typeof loginBodySchema>;
