import crypto from "crypto";
import bcrypt from "bcryptjs";

const ROUNDS = 12;

/**
 * A real hash of a random value, compared against when the account does not exist. Then
 * "no such email" costs the same bcrypt work as "wrong password", and response time does not
 * reveal which one happened (SECURITY_RULES.md §9: sign-in never reveals whether an account exists).
 */
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), ROUNDS);

export const hashPassword = (plain: string): Promise<string> => bcrypt.hash(plain, ROUNDS);

export async function verifyPassword(plain: string, hash: string | null | undefined): Promise<boolean> {
  if (!hash) {
    await bcrypt.compare(plain, DUMMY_HASH);
    return false;
  }
  return bcrypt.compare(plain, hash);
}
