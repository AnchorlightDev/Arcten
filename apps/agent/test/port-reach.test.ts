import net from "node:net";
import { describe, expect, it } from "vitest";
import { parseProbe, probePort, probePorts } from "../src/port-reach.js";

const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const reply = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe("port reachability", () => {
  it("parses ifconfig.co and plain answers", () => {
    expect(parseProbe('{"ip":"203.0.113.9","port":25566,"reachable":true}')).toEqual({ reachable: true, ip: "203.0.113.9" });
    expect(parseProbe("false\n")).toEqual({ reachable: false, ip: null });
    expect(parseProbe("<html>")).toBeNull();
  });

  it("holds a temporary listener while the probe runs, then releases it", async () => {
    const port = await freePort();
    let listeningDuringProbe = false;
    const fetchImpl = (async () => {
      listeningDuringProbe = await new Promise<boolean>((r) => { const c = net.connect(port, "127.0.0.1"); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); });
      return new Response(JSON.stringify({ ip: "203.0.113.9", port, reachable: true }));
    }) as unknown as typeof fetch;
    expect(await probePort(port, "https://probe.test/port/{port}", fetchImpl)).toEqual({ port, reachable: true, ip: "203.0.113.9", error: null });
    expect(listeningDuringProbe).toBe(true);
    const again = await new Promise<boolean>((r) => { const s = net.createServer(); s.once("error", () => r(false)); s.listen(port, () => s.close(() => r(true))); });
    expect(again).toBe(true);
  });

  it("reports service problems as unknown and stops early", async () => {
    const [a, b] = [await freePort(), await freePort()];
    const r = await probePorts([a, b], { probeUrl: "https://probe.test/{port}", gapMs: 0 }, reply("busy", 429));
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ reachable: null, error: "Probe service returned HTTP 429." });
    expect((await probePort(a, "http://insecure/{port}")).error).toMatch(/https/);
  });

  it("stops at the first reachable port when asked", async () => {
    const [a, b] = [await freePort(), await freePort()];
    const r = await probePorts([a, b], { probeUrl: "https://probe.test/{port}", stopAtFirst: true, gapMs: 0 }, reply('{"reachable":true}'));
    expect(r.map((x) => x.port)).toEqual([a]);
  });

  it("stops once enough reachable ports were found", async () => {
    const [a, b, c] = [await freePort(), await freePort(), await freePort()];
    const r = await probePorts([a, b, c], { probeUrl: "https://probe.test/{port}", stopAfter: 2, gapMs: 0 }, reply('{"reachable":true}'));
    expect(r.map((x) => x.port)).toEqual([a, b]);
  });
});
