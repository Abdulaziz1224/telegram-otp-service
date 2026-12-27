import express from "express";
import cors from "cors";
import crypto from "crypto";
import { checkCode, CodeCheck, newCode, RESEND_AFTER_MS } from "./otp";
import { prisma } from "./store";

const app = express();
app.use(express.json());
app.use(cors());

let botUsernameCache = "";
let botSendMessageFn: ((chatId: number, text: string) => Promise<void>) | null =
  null;

export const setBotUsername = (username: string) => {
  botUsernameCache = username;
};

export const setBotSendMessage = (
  fn: (chatId: number, text: string) => Promise<void>,
) => {
  botSendMessageFn = fn;
};

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/requests", async (req, res) => {
  const phoneNumber = req.body?.phoneNumber;

  if (typeof phoneNumber !== "string" || !phoneNumber) {
    return res.status(400).json({
      error:
        "phoneNumber is required. Include country code without letters/symbols.",
    });
  }

  const token = crypto.randomBytes(16).toString("hex");

  try {
    // Check if this phone number has been verified before
    const knownUser = await prisma.verifiedUser.findUnique({
      where: { phoneNumber },
    });

    if (knownUser && botSendMessageFn) {
      // Generate OTP immediately and send directly via Telegram
      const recent = await prisma.oTPRequest.findFirst({
        where: {
          requestedPhoneNumber: phoneNumber,
          codeSentAt: { gt: new Date(Date.now() - RESEND_AFTER_MS) },
        },
      });
      if (recent) {
        return res
          .status(429)
          .json({ error: "A code was sent less than a minute ago." });
      }

      const otpCode = newCode();

      await prisma.oTPRequest.create({
        data: {
          token,
          requestedPhoneNumber: phoneNumber,
          otpCode,
          codeSentAt: new Date(),
          telegramUserId: knownUser.telegramUserId,
        },
      });

      await botSendMessageFn(
        Number(knownUser.telegramUserId),
        `🔐 Sizning bir martalik tasdiqlash kodingiz: *${otpCode}*\n\nBu kod faqat bir marta ishlatilishi mumkin.`,
      );

      return res.json({
        token,
        sentDirectly: true,
        message: "OTP sent directly to the user via Telegram.",
      });
    }

    // Unknown user — create request and return the Telegram link
    await prisma.oTPRequest.create({
      data: {
        token,
        requestedPhoneNumber: phoneNumber,
        verified: false,
      },
    });

    if (!botUsernameCache) {
      return res.status(500).json({
        error: "Bot username is not configured.",
      });
    }

    const url = `https://t.me/${botUsernameCache}?start=${token}`;
    return res.json({ token, sentDirectly: false, url });
  } catch (error) {
    console.error("Failed to create OTP request:", error);
    return res.status(500).json({ error: "Database error" });
  }
});

app.get("/api/requests/:token", async (req, res) => {
  const { token } = req.params;

  try {
    const request = await prisma.oTPRequest.findUnique({ where: { token } });

    if (!request) {
      return res.status(404).json({ error: "Request not found or expired" });
    }

    res.json({
      token: request.token,
      requestedPhoneNumber: request.requestedPhoneNumber,
      verified: request.verified,
      telegramUserId:
        request.verified && request.telegramUserId
          ? request.telegramUserId.toString()
          : null,
      createdAt: request.createdAt,
    });
  } catch (error) {
    console.error("Failed to get OTP request:", error);
    return res.status(500).json({ error: "Database error" });
  }
});

const CHECK_ERRORS: Record<
  Exclude<CodeCheck, "verified">,
  { status: number; error: string }
> = {
  not_found: { status: 404, error: "Request not found" },
  no_code: { status: 409, error: "No code is waiting for this request." },
  expired: { status: 410, error: "The code has expired. Create a new request." },
  too_many_attempts: {
    status: 429,
    error: "Too many wrong codes. Create a new request.",
  },
  wrong_code: { status: 400, error: "Wrong code." },
};

app.post("/api/requests/:token/verify", async (req, res) => {
  const code = req.body?.code;
  if (typeof code !== "string" || !/^\d{5}$/.test(code)) {
    return res.status(400).json({ error: "code must be a string of 5 digits." });
  }

  try {
    const result = await checkCode(req.params.token, code);
    if (result === "verified") return res.json({ verified: true });

    const { status, error } = CHECK_ERRORS[result];
    return res.status(status).json({ error });
  } catch (error) {
    console.error("Failed to check the code:", error);
    return res.status(500).json({ error: "Database error" });
  }
});

export default app;
