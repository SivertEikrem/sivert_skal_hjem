// Tester logikken i docs/email.js uten nettleser.
import { assert, assertEquals, assertFalse, assertStringIncludes } from "jsr:@std/assert@1";
import "../../../docs/email.js";

// deno-lint-ignore no-explicit-any
const { createEmailAlerts } = (globalThis as any).EmailAlerts;

// deno-lint-ignore no-explicit-any
function setup(o: { row?: any; error?: any; rpc?: (n: string, a: any) => any; invoke?: () => any; email?: string } = {}) {
  const calls: unknown[] = [];
  const sb = {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: () => Promise.resolve({ data: o.row ?? null, error: o.error ?? null }) }),
      }),
    }),
    rpc: (n: string, a: unknown) => (calls.push([n, a]), Promise.resolve(o.rpc?.(n, a) ?? { data: null, error: null })),
    functions: { invoke: (n: string) => (calls.push([n]), Promise.resolve(o.invoke?.() ?? { data: { status: "ok" }, error: null })) },
  };
  return { alerts: createEmailAlerts(sb, { id: "u1", email: o.email ?? "A@example.com" }), calls };
}

Deno.test("email.js: ny bruker har e-post tilgjengelig, men av", async () => {
  const { alerts } = setup();
  assertEquals(await alerts.load(), { available: true, enabled: false, verified: false });
});

Deno.test("email.js: på bare når adressen er bekreftet og fortsatt den samme", async () => {
  assert((await setup({ row: { enabled: true, verified_email: "a@example.com" } }).alerts.load()).enabled);
  const changed = await setup({ row: { enabled: true, verified_email: "gammel@example.com" } }).alerts.load();
  assertFalse(changed.enabled);
  assertFalse(changed.verified);
});

Deno.test("email.js: mangler tabellen, skjules e-postvalget", async () => {
  assertFalse((await setup({ error: { code: "PGRST205" } }).alerts.load()).available);
});

Deno.test("email.js: koden sjekkes for form før den sendes, og mellomrom godtas", async () => {
  const { alerts, calls } = setup({ rpc: () => ({ data: "ok", error: null }) });
  await alerts.load();
  assertFalse((await alerts.confirm("12345")).ok);
  assertEquals(calls.length, 0);
  assert((await alerts.confirm(" 123 456 ")).ok);
  assertEquals(calls, [["confirm_email_code", { p_code: "123456" }]]);
  assert(alerts.state.enabled);
});

Deno.test("email.js: alle avslag har en forklaring, og slår ikke på noe", async () => {
  for (const data of ["feil", "for_mange", "utlopt"]) {
    const { alerts } = setup({ rpc: () => ({ data, error: null }) });
    const res = await alerts.confirm("123456");
    assertFalse(res.ok);
    assertFalse(res.text.includes("Noe gikk galt"));
    assertFalse(alerts.state.enabled);
  }
  for (const status of ["vent", "for_mange", "fullt", "av"]) {
    const res = await setup({ invoke: () => ({ data: { status }, error: null }) }).alerts.sendCode();
    assertEquals(res.status, status);
    assertFalse(res.text.includes("Noe gikk galt"));
  }
});

Deno.test("email.js: uventede feil gir en melding i stedet for å kaste", async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const { alerts } = setup({ rpc: () => ({ data: null, error: { message: "x" } }), invoke: () => ({ data: null, error: {} }) });
    assertStringIncludes((await alerts.setEnabled(true)).text, "Noe gikk galt");
    assertStringIncludes((await alerts.sendCode()).text, "Noe gikk galt");
    assertFalse(alerts.state.enabled);
  } finally {
    console.error = original;
  }
});
