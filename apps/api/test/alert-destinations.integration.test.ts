import { afterAll, beforeAll, expect, it } from "vitest";
import { alertNotificationDelivery } from "../../worker/src/notifications.js";
import { client, OWNER, setupTestApp } from "./helpers.js";

const URL = "/api/v1/settings/notifications/webhooks";
let t: Awaited<ReturnType<typeof setupTestApp>>, owner: ReturnType<typeof client>;
let ours: string, theirs: string, channel: string;

/** The wrong key: messages are queued but can't be opened, so nothing leaves the test. */
const deliver = () => alertNotificationDelivery(t.sql, Buffer.alloc(32))();
const alert = (label: string, org: string | null) => t.sql`
  INSERT INTO alerts (id, organization_id, kind, severity, target_type, target_id, target_label, message, dedupe_key)
  VALUES (gen_random_uuid(), ${org}, 'deployment_failed', 'warning', 'service', gen_random_uuid(), ${label}, 'x', ${label})`;
const queued = async () => (await t.sql<{ label: string }[]>`SELECT payload->>'targetLabel' AS label FROM alert_deliveries WHERE webhook_id = ${channel} ORDER BY 1`).map((r) => r.label);

beforeAll(async () => {
  t = await setupTestApp();
  owner = client(t.app);
  await owner.post("/api/v1/setup", { ...OWNER, bootstrapToken: t.bootstrapToken });
  ours = (await owner.post("/api/v1/organizations", { name: "Ours" })).body.id;
  theirs = (await owner.post("/api/v1/organizations", { name: "Theirs" })).body.id;
  const made = await owner.post(URL, { name: "Chat", channelType: "discord", url: "https://discord.com/api/webhooks/1/abc" });
  expect(made.status).toBe(201);
  channel = made.body.id;
});
afterAll(() => t.close());

it("sends every alert until an organisation is chosen, and then only that one's", async () => {
  await alert("a-ours", ours); await alert("a-theirs", theirs); await alert("a-node", null);
  await deliver();
  expect(await queued()).toEqual(["a-node", "a-ours", "a-theirs"]);

  expect((await owner.patch(`${URL}/${channel}`, { organizationId: ours })).status).toBe(204);
  expect((await owner.get(URL)).body.items[0]).toMatchObject({ organizationId: ours, organizationName: "Ours", enabled: true });
  // What was still waiting for the others is dropped.
  expect(await queued()).toEqual(["a-ours"]);

  await alert("b-ours", ours); await alert("b-theirs", theirs); await alert("b-node", null);
  await deliver();
  expect(await queued()).toEqual(["a-ours", "b-ours"]);
});

it("doesn't send old alerts when it starts to cover more", async () => {
  expect((await owner.patch(`${URL}/${channel}`, { organizationId: null })).status).toBe(204);
  await deliver();
  expect(await queued()).toEqual(["a-ours", "b-ours"]);
  await alert("c-theirs", theirs);
  await deliver();
  expect(await queued()).toEqual(["a-ours", "b-ours", "c-theirs"]);
});

it("keeps the organisation when something else changes, and refuses one that isn't there", async () => {
  await owner.patch(`${URL}/${channel}`, { organizationId: theirs });
  await owner.patch(`${URL}/${channel}`, { name: "Renamed" });
  expect((await owner.get(URL)).body.items[0]).toMatchObject({ name: "Renamed", organizationId: theirs });
  const nowhere = crypto.randomUUID();
  expect((await owner.patch(`${URL}/${channel}`, { organizationId: nowhere })).status).toBe(404);
  expect((await owner.post(URL, { name: "x", channelType: "discord", url: "https://discord.com/api/webhooks/1/abc", organizationId: nowhere })).status).toBe(404);
  const made = await owner.post(URL, { name: "Second", channelType: "discord", url: "https://discord.com/api/webhooks/1/abc", organizationId: ours });
  expect((await owner.get(URL)).body.items.find((c: { id: string }) => c.id === made.body.id).organizationId).toBe(ours);
});
