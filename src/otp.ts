import crypto from "crypto";
import { prisma } from "./store";

export const CODE_TTL_MS = 5 * 60 * 1000;
export const RESEND_AFTER_MS = 60 * 1000;
export const MAX_ATTEMPTS = 5;

export const newCode = () => crypto.randomInt(10000, 100000).toString();

const sameCode = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export type CodeCheck =
  | "verified"
  | "not_found"
  | "no_code"
  | "expired"
  | "too_many_attempts"
  | "wrong_code";

export async function checkCode(
  token: string,
  code: string,
): Promise<CodeCheck> {
  const request = await prisma.oTPRequest.findUnique({ where: { token } });
  if (!request) return "not_found";
  if (!request.otpCode || !request.codeSentAt) return "no_code";
  if (Date.now() - request.codeSentAt.getTime() > CODE_TTL_MS) return "expired";

  // Count the attempt first, in one statement, so parallel guesses cannot pass the limit.
  const counted = await prisma.oTPRequest.updateMany({
    where: { token, attempts: { lt: MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count === 0) return "too_many_attempts";
  if (!sameCode(code, request.otpCode)) return "wrong_code";

  // The code works once: a second request with the same code finds nothing to update.
  const used = await prisma.oTPRequest.updateMany({
    where: { token, otpCode: request.otpCode },
    data: { verified: true, otpCode: null },
  });
  return used.count === 1 ? "verified" : "no_code";
}
