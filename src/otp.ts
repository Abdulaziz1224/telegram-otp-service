import crypto from "crypto";
import { prisma } from "./store";

export const CODE_TTL_MS = 5 * 60 * 1000;
export const RESEND_AFTER_MS = 60 * 1000;
export const MAX_ATTEMPTS = 5;
export const MAX_CODES_PER_HOUR = 5;

export const newCode = () => crypto.randomInt(10000, 100000).toString();

const sameCode = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

// Saves a new code for the number, or returns null if it had one less than a minute ago or too many this hour.
// The lock makes parallel requests for one number wait for each other, so they cannot all pass the check.
export async function issueCode(
  token: string,
  phoneNumber: string,
  telegramUserId: bigint,
): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${phoneNumber}))`;

    const now = Date.now();
    const lastHour = await tx.oTPRequest.findMany({
      where: {
        requestedPhoneNumber: phoneNumber,
        codeSentAt: { gt: new Date(now - 60 * 60 * 1000) },
      },
      orderBy: { codeSentAt: "desc" },
      take: MAX_CODES_PER_HOUR,
      select: { codeSentAt: true },
    });
    const last = lastHour[0]?.codeSentAt?.getTime() ?? 0;
    if (now - last < RESEND_AFTER_MS || lastHour.length === MAX_CODES_PER_HOUR) {
      return null;
    }

    const otpCode = newCode();
    await tx.oTPRequest.create({
      data: {
        token,
        requestedPhoneNumber: phoneNumber,
        otpCode,
        codeSentAt: new Date(now),
        telegramUserId,
      },
    });
    return otpCode;
  });
}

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
