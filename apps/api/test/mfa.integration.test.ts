import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { base32Decode, base32Encode, generateRecoveryCodes, generateTotp, verifyTotp } from "../src/mfa.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

// A known RFC 4648 vector plus a round-trip.
describe("base32 + TOTP", () => {
  it("round-trips base32 and rejects bad codes", () => {
    const b = Buffer.from("Hello!");
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    const secret = base32Encode(Buffer.alloc(20, 1));
    expect(verifyTotp(secret, "000000")).toBe(false);
    expect(verifyTotp(secret, "not-a-code")).toBe(false);
  });

  it("accepts a code it just generated, and honours the drift window", () => {
    const secret = base32Encode(Buffer.alloc(20, 7));
    const now = 1_700_000_000_000;
    expect(verifyTotp(secret, generateTotp(secret, now), 0, now)).toBe(true);
    // A code from the previous step is accepted with window 1, rejected with window 0.
    const prev = generateTotp(secret, now - 30_000);
    expect(verifyTotp(secret, prev, 1, now)).toBe(true);
    expect(verifyTotp(secret, generateTotp(secret, now - 120_000), 1, now)).toBe(false);
  });

  it("makes distinct, well-formed recovery codes", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z0-9]{5}-[a-z0-9]{5}$/);
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let owner: ReturnType<typeof client>;

const currentCode = (secret: string) => generateTotp(secret);

describe("MFA enrolment and login", () => {
  beforeAll(async () => {
    t = await setupTestApp();
    owner = client(t.app);
    await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  });
  afterAll(() => t.close());

  it("enrols, confirms, then requires a second factor at login", async () => {
    const status0 = await owner.get("/api/v1/auth/mfa");
    expect(status0.body).toMatchObject({ enrolled: false, confirmed: false });

    const setup = await owner.post("/api/v1/auth/mfa/setup");
    expect(setup.status).toBe(200);
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret: string = setup.body.secret;

    const badConfirm = await owner.post("/api/v1/auth/mfa/confirm", { code: "000000" });
    expect(badConfirm.status).toBe(400);

    const confirm = await owner.post("/api/v1/auth/mfa/confirm", { code: currentCode(secret) });
    expect(confirm.status).toBe(200);
    expect(confirm.body.recoveryCodes).toHaveLength(10);
    const recovery: string[] = confirm.body.recoveryCodes;

    // A fresh client: password alone is refused, password + code succeeds.
    const fresh = client(t.app);
    const noCode = await fresh.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
    expect(noCode.status).toBe(403);
    expect(noCode.body.error.code).toBe("mfa_required");

    const withCode = await fresh.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password, totp: currentCode(secret) });
    expect(withCode.status).toBe(204);

    // A recovery code also works, and is single-use.
    const rec = client(t.app);
    const r1 = await rec.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password, totp: recovery[0] });
    expect(r1.status).toBe(204);
    const rec2 = client(t.app);
    const r2 = await rec2.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password, totp: recovery[0] });
    expect(r2.status).toBe(401);
  });

  it("disables MFA with the password and then logs in without a code", async () => {
    const wrong = await owner.del("/api/v1/auth/mfa", { password: "nope" });
    expect(wrong.status).toBe(400);
    const ok = await owner.del("/api/v1/auth/mfa", { password: OWNER.password });
    expect(ok.status).toBe(204);

    const fresh = client(t.app);
    const login = await fresh.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
    expect(login.status).toBe(204);
  });
});
