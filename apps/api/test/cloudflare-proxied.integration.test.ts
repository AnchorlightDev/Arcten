import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allCloudflareAddresses } from "../src/cloudflare.js";
import { setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
  const ranges = ["104.16.0.0/13", "172.64.0.0/13", "2606:4700::/32"];
  await t.sql`INSERT INTO platform_settings (key, value) VALUES ('cloudflare_source_ranges', ${t.sql.json({ ranges, fetchedAt: Date.now(), hash: "x" })})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
});
afterAll(() => t.close());

describe("Cloudflare-proxied DNS", () => {
  it("recognises Cloudflare edge addresses", async () => {
    expect(await allCloudflareAddresses(t.sql, ["104.21.19.202", "172.67.188.156", "2606:4700:3036::6815:13ca"])).toBe(true);
    expect(await allCloudflareAddresses(t.sql, ["104.21.19.202", "209.177.158.208"])).toBe(false);
    expect(await allCloudflareAddresses(t.sql, [])).toBe(false);
  });
});
