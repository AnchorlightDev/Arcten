import { describe, expect, it } from "vitest";
import { disablePaperVelocity, mergePaperGlobal, readPaperVelocity, readVelocityServers, velocityToml } from "../src/network-config.js";

describe("velocity.toml", () => {
  const toml = velocityToml({ motd: 'CFC "Network"', maxPlayers: 200, backends: [{ name: "lobby", address: "ls-mc-lobby-1234abcd:25565" }, { name: "survival", address: "ls-mc-survival-5678abcd:25565" }], try: ["lobby", "ghost", "survival"] });
  it("uses modern forwarding, the secret file and the fixed container port", () => {
    expect(toml).toMatch(/^player-info-forwarding-mode = "modern"$/m);
    expect(toml).toMatch(/^forwarding-secret-file = "forwarding.secret"$/m);
    expect(toml).toMatch(/^bind = "0.0.0.0:25565"$/m);
    expect(toml).toMatch(/^online-mode = true$/m);
    expect(toml).toContain('motd = "CFC \\"Network\\""');
  });
  it("lists backends and drops unknown names from the try order", () => {
    expect(toml).toContain('lobby = "ls-mc-lobby-1234abcd:25565"');
    expect(toml).toContain('try = ["lobby", "survival"]');
    expect(readVelocityServers(toml)).toEqual({ mode: "modern", servers: { lobby: "ls-mc-lobby-1234abcd:25565", survival: "ls-mc-survival-5678abcd:25565" } });
  });
  it("refuses names and addresses that could inject TOML", () => {
    expect(() => velocityToml({ motd: "", maxPlayers: 1, backends: [{ name: 'x"]\n[evil', address: "a:25565" }], try: [] })).toThrow(/Invalid backend name/);
    expect(() => velocityToml({ motd: "", maxPlayers: 1, backends: [{ name: "x", address: 'a:1"\nonline-mode = false' }], try: [] })).toThrow(/Invalid backend address/);
  });
});

describe("paper-global.yml", () => {
  const existing = `# Paper's global config\n_version: 29\nproxies:\n  bungee-cord:\n    online-mode: true\n  velocity:\n    enabled: false\n    online-mode: false\n    secret: ''\nchunk-loading-basic:\n  autoconfig-send-distance: true # keep me\n`;
  it("turns on Velocity forwarding and keeps everything else, comments included", () => {
    const out = mergePaperGlobal(existing, "s3cretValue_0123456789");
    expect(readPaperVelocity(out)).toEqual({ enabled: true, secret: "s3cretValue_0123456789" });
    expect(out).toContain("# Paper's global config");
    expect(out).toContain("autoconfig-send-distance: true # keep me");
    expect(out).toMatch(/bungee-cord:\n\s+online-mode: false/);
  });
  it("creates the file when Paper hasn't yet", () => {
    expect(readPaperVelocity(mergePaperGlobal(null, "abcabcabcabcabcabc"))).toEqual({ enabled: true, secret: "abcabcabcabcabcabc" });
  });
  it("turns forwarding back off when a server leaves its network", () => {
    const on = mergePaperGlobal(existing, "s3cretValue_0123456789");
    expect(readPaperVelocity(disablePaperVelocity(on)).enabled).toBe(false);
    expect(disablePaperVelocity(existing)).toBeNull(); // already off: leave the file alone
  });
  it("refuses to overwrite a file it can't parse", () => {
    expect(() => mergePaperGlobal("proxies: [unclosed", "abcabcabcabcabcabc")).toThrow(/isn't valid YAML/);
  });
});
