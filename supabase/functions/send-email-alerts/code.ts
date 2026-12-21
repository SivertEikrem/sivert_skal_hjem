// Kode på e-post: brukeren viser at adressen er hans før vi sender varsler dit.
// Koden sjekkes av confirm_email_code() i databasen (008_epost.sql), som også har takene.

import { buildCodeEmail } from "./logic.ts";
import type { OutgoingMail, SendResult } from "./resend.ts";

export type Reservation = "ok" | "vent" | "for_mange" | "fullt";
export type CodeStatus = Reservation | "ikke_innlogget" | "feil";

export type CodeDeps = {
  /** Brukeren bak innloggingen, eller null hvis den ikke er gyldig. */
  getUser(jwt: string): Promise<{ id: string; email: string } | null>;
  /** Lagrer koden og teller den, hvis brukeren er innenfor takene. */
  reserve(userId: string, email: string, codeHash: string): Promise<Reservation>;
  send(mail: OutgoingMail): Promise<SendResult>;
};

/** Seks tilfeldige siffer, jevnt fordelt. */
export function newCode(): string {
  const limit = 4_294_000_000; // største multiplum av en million under 2^32
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}

/** Må gi samme svar som sha256-uttrykket i confirm_email_code(). */
export async function hashCode(userId: string, code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}:${code}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sendCode(deps: CodeDeps, jwt: string): Promise<CodeStatus> {
  const user = await deps.getUser(jwt);
  if (!user) return "ikke_innlogget";

  const code = newCode();
  const reserved = await deps.reserve(user.id, user.email, await hashCode(user.id, code));
  if (reserved !== "ok") return reserved;

  const res = await deps.send({
    to: user.email,
    email: buildCodeEmail(code),
    idempotencyKey: `kode-${crypto.randomUUID()}`,
    oneOff: true,
  });
  if (res.status !== "ok") {
    console.error(`send-email-alerts: koden ble ikke sendt (${res.message})`);
    return "feil";
  }
  return "ok";
}
