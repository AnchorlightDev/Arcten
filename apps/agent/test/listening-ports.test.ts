import { describe, expect, it } from "vitest";
import { parseProcNet } from "../src/listening-ports.js";

const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0000000000000000 100 0 0 10 0
   2: 0A00000F:0016 0A000001:D2F0 01 00000000:00000000 02:00098A4C 00000000     0        0 3 4 0000000000000000 20 4 30 10 -1
`;
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:63DD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4 1 0000000000000000 100 0 0 10 0
`;
const UDP = `   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  100: 00000000:4A9B 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 5 2 0000000000000000 0
`;

describe("parseProcNet", () => {
  it("returns listening TCP ports only", () => {
    expect(parseProcNet(TCP, "0A")).toEqual([22, 8080]);
    expect(parseProcNet(TCP6, "0A")).toEqual([25565]);
  });
  it("returns bound UDP ports", () => {
    expect(parseProcNet(UDP, "07")).toEqual([19099]);
  });
  it("ignores empty or malformed tables", () => {
    expect(parseProcNet("", "0A")).toEqual([]);
    expect(parseProcNet("header\ngarbage line", "0A")).toEqual([]);
  });
});
