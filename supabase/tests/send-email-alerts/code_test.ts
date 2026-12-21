import { assert, assertEquals, assertFalse, assertNotEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { hashCode, newCode, sendCode } from "../../functions/send-email-alerts/code.ts";
import type { OutgoingMail } from "../../functions/send-email-alerts/resend.ts";

Deno.test("newCode: alltid seks siffer, og ikke den samme hver gang", () => {
  const codes = Array.from({ length: 500 }, newCode);
  for (const c of codes) assert(/^\d{6}$/.test(c), c);
  assert(new Set(codes).size > 480);
});

Deno.test("hashCode: samme som i databasen, og ulik for hver bruker", async () => {
  // select encode(sha256(convert_to('u1:123456','UTF8')),'hex');
  assertEquals(await hashCode("u1", "123456"), "7d9fc8015440cc386be33b15013e5e5b8dc852852e135ac5f5d6a446ff12b724");
  assertNotEquals(await hashCode("u2", "123456"), await hashCode("u1", "123456"));
});

Deno.test("sendCode: koden i e-posten er den som ble lagret, og bare avtrykket lagres", async () => {
  const mails: OutgoingMail[] = [];
  let hash = "";
  const status = await sendCode({
    getUser: () => Promise.resolve({ id: "u1", email: "a@example.com" }),
    reserve: (_id, _email, h) => (hash = h, Promise.resolve("ok")),
    send: (m) => (mails.push(m), Promise.resolve({ status: "ok" })),
  }, "jwt");
  assertEquals(status, "ok");
  const code = mails[0].email.text.match(/\b\d{6}\b/)![0];
  assertEquals(hash, await hashCode("u1", code));
  assertFalse(hash.includes(code));
  assertStringIncludes(mails[0].email.subject, code);
  assertStringIncludes(mails[0].email.html, code);
  assert(mails[0].oneOff);
});
