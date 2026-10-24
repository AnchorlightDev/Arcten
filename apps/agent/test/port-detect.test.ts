import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { choosePort, openPorts, parseExposedPorts, tcpOpen } from "../src/port-detect.js";

const servers: net.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });
const listen = () => new Promise<number>((resolve) => {
  const s = net.createServer((c) => c.destroy());
  servers.push(s);
  s.listen(0, "127.0.0.1", () => resolve((s.address() as net.AddressInfo).port));
});

describe("port detection", () => {
  it("finds listening ports and ignores closed ones", async () => {
    const a = await listen();
    const b = await listen();
    expect(await tcpOpen("127.0.0.1", a)).toBe(true);
    const closed = [1, 2, 3].map((n) => (a + b + n) % 60000 + 1024).filter((p) => p !== a && p !== b);
    expect(await openPorts("127.0.0.1", [a, b, ...closed])).toEqual([a, b].sort((x, y) => x - y));
  });

  it("parses EXPOSEd TCP ports", () => {
    expect(parseExposedPorts('{"8080/tcp":{},"53/udp":{},"9000":{}}')).toEqual([8080, 9000]);
    expect(parseExposedPorts("null")).toEqual([]);
    expect(parseExposedPorts("not json")).toEqual([]);
  });

  it("prefers PORT, then a healthy port, then EXPOSE, then the lowest", async () => {
    const never = async () => false;
    expect(await choosePort([3000, 8080], { preferred: 3000, exposed: [], answersHealth: never })).toBe(3000);
    expect(await choosePort([5000, 8080], { preferred: 3000, exposed: [], answersHealth: async (p) => p === 8080 })).toBe(8080);
    expect(await choosePort([5000, 8080], { preferred: 3000, exposed: [8080], answersHealth: never })).toBe(8080);
    expect(await choosePort([9229, 5000], { preferred: 3000, exposed: [], answersHealth: never })).toBe(9229);
    expect(await choosePort([], { preferred: 3000, exposed: [], answersHealth: never })).toBeNull();
  });
});
