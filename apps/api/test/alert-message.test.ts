import { describe, expect, it } from "vitest";
import { alertEmail, alertUrl, discordBody, lasted } from "../../worker/src/alert-message.js";

const id = "9acaca73-ba61-48da-a19e-32c9417825f4";
const lag = {
  kind: "server_lag", severity: "warning", status: "active", targetType: "external_server", targetId: id, targetLabel: "Survival",
  message: "Survival froze for 6.7 seconds. Shop caused the lag, in Sync.run.", firstSeenAt: "2026-12-29T10:09:00Z", resolvedAt: "2026-12-29T10:36:00Z",
  lag: { kind: "freeze", worstMs: 6700, online: 12, headline: "Shop caused the lag", detail: "This plugin used 97% of the freeze.", causes: [{ name: "Shop", share: 0.97, method: "com.shop.Sync.run", waiting: "database" }] },
};
const node = { kind: "node_offline", severity: "warning", targetType: "node", targetId: id, targetLabel: "cresent", message: "Node cresent is offline", firstSeenAt: "2026-12-29T09:50:00Z", resolvedAt: "2026-12-29T09:58:00Z" };
const embed = (event: string, payload: unknown) => discordBody(event, payload).embeds[0]!;

describe("alert messages", () => {
  it("says what froze, what caused it and where to look", () => {
    const e = embed("alert.firing", { ...lag, url: "https://panel.example.com/x" });
    expect(e).toMatchObject({ title: "Survival froze for 6.7 seconds", url: "https://panel.example.com/x", description: "Shop caused the lag.\nThis plugin used 97% of the freeze.", color: 0xf39c12, timestamp: "2026-12-29T10:09:00.000Z" });
    expect(e.fields).toEqual([
      { name: "What used the time", value: "97% Shop, waiting for its database", inline: false }, { name: "Method", value: "`com.shop.Sync.run`", inline: false },
      { name: "Server", value: "Survival", inline: true }, { name: "Severity", value: "Warning", inline: true }, { name: "Players online", value: "12", inline: true },
    ]);
  });
  it("doesn't say that something is broken once it is over", () => {
    expect(embed("alert.resolved", lag)).toMatchObject({ title: "Survival is running normally again", color: 0x2ecc71, fields: [{ name: "Server" }] });
    expect(embed("alert.resolved", node)).toMatchObject({ title: "Resolved: Node offline", description: "The problem was: Node cresent is offline", fields: [{ name: "Node", value: "cresent" }, { name: "Lasted", value: "8 minutes" }] });
  });
  it("keeps names from turning into formatting, and stays within Discord's limits", () => {
    const e = embed("alert.firing", { ...node, targetLabel: "my_*node*", message: `[x](https://evil.example) ${"a".repeat(9000)}` });
    expect(e.fields[0]!.value).toBe("my\\_\\*node\\*");
    expect(e.description.startsWith("\\[x\\]\\(")).toBe(true);
    expect(e.description.length).toBeLessThanOrEqual(4096);
    for (const bad of [null, 5, {}, { lag: {} }, { firstSeenAt: "x", lag: 7 }]) for (const event of ["alert.firing", "alert.resolved", "alert.test"]) {
      const b = embed(event, bad);
      expect(b.title && b.description).toBeTruthy();
    }
  });
  it("links to the page the alert is about", () => {
    expect(alertUrl("https://panel.example.com", lag)).toBe(`https://panel.example.com/minecraft/external/${id}/upkeep`);
    expect(alertUrl("https://panel.example.com/", node)).toBe(`https://panel.example.com/nodes/${id}`);
    expect(alertUrl("https://panel.example.com", { targetType: "static_site", targetId: id })).toBe("https://panel.example.com/monitoring");
    expect(alertUrl("https://panel.example.com", { targetType: "uptime_monitor", targetId: id })).toBe("https://panel.example.com/status");
    for (const none of ["", "http://localhost:3000", "nope"]) expect(alertUrl(none, node)).toBeNull();
  });
  it("says what a malware check found, and that it may be harmless", () => {
    const file = "/plugins/.paper-remapped/worldguard.jar";
    const payload = { kind: "file_malware", severity: "warning", targetType: "external_server", targetId: id, targetLabel: "Hub", message: "Possible malware on Hub.", foundCount: 5, found: [{ file, result: "suspicious", signs: ["It mines."] }] };
    const e = embed("alert.firing", payload);
    expect(e.title).toBe("Possible malware on Hub");
    expect(e.description).toContain("sign, not proof");
    expect(e.description).toContain("Paper keeps its own converted copies");
    expect(e.fields).toMatchObject([{ name: file, value: "It mines." }, { name: "More", value: "4 more in Arcten." }, { name: "Server", value: "Hub" }, { name: "Severity" }]);
    expect(alertUrl("https://panel.example.com", payload)).toBe(`https://panel.example.com/minecraft/external/${id}/files`);
    expect(embed("alert.firing", { ...payload, found: [{ file, result: "malware", signs: [] }] })).toMatchObject({ title: "Malware found on Hub", description: expect.stringContaining("Stop the server") });
  });
  it("names the uptime monitor that is down", () => {
    const monitor = { kind: "uptime_down", severity: "critical", targetType: "uptime_monitor", targetId: id, targetLabel: "Shop", message: "Shop is down. The connection was refused.", firstSeenAt: "2026-12-29T09:50:00Z", resolvedAt: "2026-12-29T09:58:00Z" };
    expect(alertEmail("alert.firing", monitor).subject).toBe("Arcten: Uptime monitor down (Shop)");
    expect(embed("alert.resolved", monitor)).toMatchObject({ title: "Resolved: Uptime monitor down", fields: [{ name: "Where", value: "Shop" }, { name: "Lasted", value: "8 minutes" }] });
  });
  it("writes a readable email", () => {
    const mail = alertEmail("alert.firing", { ...node, url: "https://panel.example.com/nodes/1" });
    expect(mail.subject).toBe("Arcten: Node offline (cresent)");
    expect(mail.message).toBe("Node offline\n\nNode cresent is offline\n\nNode: cresent\nSeverity: Warning\nTime: 2026-12-29 09:50 UTC\n\nOpen in Arcten: https://panel.example.com/nodes/1\n");
    expect([0, 60_000, 3_660_000, 90_000_000].map(lasted)).toEqual(["less than a minute", "1 minute", "1 hour 1 minute", "1 day 1 hour"]);
  });
});
