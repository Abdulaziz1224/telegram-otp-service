import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Telegram } from "telegraf";

process.env.TELEGRAM_BOT_TOKEN = "1:test";
import app, { setBotSendMessage, setBotUsername } from "../src/api";
import { CODE_TTL_MS, MAX_ATTEMPTS, MAX_CODES_PER_HOUR } from "../src/otp";
import { prisma } from "../src/store";
import { bot, initBot } from "../src/telegram";

const PHONE = "998900000001";
const USER_ID = 501;
let server: Server;
let base: string;
let sent: string[];

before(async () => {
  server = app.listen(0);
  await new Promise((done) => server.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/requests`;
  setBotUsername("test_bot");
  setBotSendMessage(async (_chat, text) => void sent.push(text));
  initBot();
  bot!.botInfo = { id: 1, is_bot: true, first_name: "t", username: "test_bot" } as never;
  Telegram.prototype.callApi = (async (_method: string, payload: { text: string }) => {
    sent.push(payload.text);
    return {};
  }) as never;
});

after(async () => {
  server.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  sent = [];
  await prisma.oTPRequest.deleteMany();
  await prisma.userToken.deleteMany();
  await prisma.verifiedUser.deleteMany();
});

const call = async (path: string, body?: object) => {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const lastCode = () => sent[sent.length - 1]!.match(/\*(\d{5})\*/)![1]!;
const wrong = (code: string) => (code === "11111" ? "22222" : "11111");
const know = () =>
  prisma.verifiedUser.create({ data: { phoneNumber: PHONE, telegramUserId: USER_ID } });

let updateId = 0;
const message = (extra: object) =>
  bot!.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: USER_ID, type: "private", first_name: "U" },
      from: { id: USER_ID, is_bot: false, first_name: "U" },
      ...extra,
    },
  } as never);
const start = (token: string) =>
  message({
    text: `/start ${token}`,
    entities: [{ type: "bot_command", offset: 0, length: 6 }],
  });
const share = (user_id?: number, phone_number = PHONE) =>
  message({ contact: { phone_number, first_name: "U", user_id } });

test("a known number is not verified until the code is entered", async () => {
  await know();
  const { token, sentDirectly } = (await call("", { phoneNumber: PHONE })).body;
  assert.equal(sentDirectly, true);

  const waiting = (await call(`/${token}`)).body;
  assert.equal(waiting.verified, false);
  assert.equal(waiting.telegramUserId, null);
  assert.ok(!JSON.stringify(waiting).includes(lastCode()));

  assert.equal((await call(`/${token}/verify`, { code: wrong(lastCode()) })).status, 400);
  assert.equal((await call(`/${token}/verify`, { code: lastCode() })).status, 200);

  const done = (await call(`/${token}`)).body;
  assert.equal(done.verified, true);
  assert.equal(done.telegramUserId, String(USER_ID));
});

test("a new number goes through the bot, then the code", async () => {
  const { token, url } = (await call("", { phoneNumber: PHONE })).body;
  assert.equal(url, `https://t.me/test_bot?start=${token}`);
  assert.equal((await call(`/${token}/verify`, { code: "12345" })).status, 409);

  await start(token);
  await share(USER_ID);
  assert.equal((await call(`/${token}`)).body.verified, false);
  assert.equal((await call(`/${token}/verify`, { code: lastCode() })).status, 200);
  assert.equal((await call(`/${token}`)).body.verified, true);
});

test("a contact that is not the sender's own gets no code", async () => {
  const { token } = (await call("", { phoneNumber: PHONE })).body;
  await start(token);
  for (const owner of [undefined, USER_ID + 1]) {
    await share(owner);
    assert.doesNotMatch(sent[sent.length - 1]!, /\d{5}/);
  }
  assert.equal(await prisma.verifiedUser.count(), 0);
});

test("a code works once", async () => {
  await know();
  const { token } = (await call("", { phoneNumber: PHONE })).body;
  const code = lastCode();
  const both = await Promise.all([1, 2].map(() => call(`/${token}/verify`, { code })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
});

test("guessing stops at the limit, also in parallel", async () => {
  await know();
  const { token } = (await call("", { phoneNumber: PHONE })).body;
  const code = lastCode();
  const guesses = await Promise.all(
    Array.from({ length: MAX_ATTEMPTS + 5 }, () =>
      call(`/${token}/verify`, { code: wrong(code) }),
    ),
  );
  assert.equal(guesses.filter((r) => r.status === 400).length, MAX_ATTEMPTS);
  assert.equal((await call(`/${token}/verify`, { code })).status, 429);
  assert.equal((await call(`/${token}`)).body.verified, false);
});

test("an old code is refused", async () => {
  await know();
  const { token } = (await call("", { phoneNumber: PHONE })).body;
  await prisma.oTPRequest.update({
    where: { token },
    data: { codeSentAt: new Date(Date.now() - CODE_TTL_MS - 1000) },
  });
  assert.equal((await call(`/${token}/verify`, { code: lastCode() })).status, 410);
});

test("a second code within a minute is refused", async () => {
  await know();
  assert.equal((await call("", { phoneNumber: PHONE })).status, 200);
  assert.equal((await call("", { phoneNumber: PHONE })).status, 429);
  assert.equal(sent.length, 1);
});

test("parallel requests for one number send one code", async () => {
  await know();
  const answers = await Promise.all(
    Array.from({ length: 10 }, () => call("", { phoneNumber: PHONE })),
  );
  assert.equal(answers.filter((r) => r.status === 200).length, 1);
  assert.equal(answers.filter((r) => r.status === 429).length, 9);
  assert.equal(sent.length, 1);
});

test("a number gets a limited number of codes an hour", async () => {
  await know();
  const minutesPass = async (minutes: number) => {
    for (const { token, codeSentAt } of await prisma.oTPRequest.findMany()) {
      await prisma.oTPRequest.update({
        where: { token },
        data: { codeSentAt: new Date(codeSentAt!.getTime() - minutes * 60 * 1000) },
      });
    }
  };
  for (let i = 0; i < MAX_CODES_PER_HOUR; i++) {
    assert.equal((await call("", { phoneNumber: PHONE })).status, 200);
    await minutesPass(2);
  }
  assert.equal((await call("", { phoneNumber: PHONE })).status, 429);
  await minutesPass(60);
  assert.equal((await call("", { phoneNumber: PHONE })).status, 200);
});

test("bad input is refused", async () => {
  assert.equal((await call("", {})).status, 400);
  assert.equal((await call("", { phoneNumber: { not: "" } })).status, 400);
  assert.equal((await call("/none/verify", { code: "12345" })).status, 404);
  assert.equal((await call("/none/verify", { code: 12345 })).status, 400);
  assert.equal((await call("/none")).status, 404);
});
