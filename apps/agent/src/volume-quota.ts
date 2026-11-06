import http from "node:http";

const SOCKET = "/run/arcten-volume-quota.sock";

async function request(path: string, body: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, path, method: "POST", headers: { "content-type": "application/json" }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        let result: Record<string, unknown>;
        try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return reject(new Error("Quota helper returned invalid data.")); }
        if ((res.statusCode ?? 500) >= 300) return reject(new Error(typeof result.error === "string" ? result.error : "Quota helper rejected the request."));
        resolve(result);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Quota helper timed out.")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

export async function persistentVolumeQuotaFacts(): Promise<{
  persistentVolumeQuotaSupported: boolean; persistentVolumeQuotaReason: string;
  databaseVolumeQuotaSupported: boolean; databaseVolumeQuotaReason: string;
}> {
  try {
    const result = await request("/v1/status", {});
    return {
      persistentVolumeQuotaSupported: result.supported === true,
      persistentVolumeQuotaReason: typeof result.reason === "string" ? result.reason : "",
      databaseVolumeQuotaSupported: result.databaseVolumeQuotaSupported === true,
      databaseVolumeQuotaReason: typeof result.databaseVolumeQuotaReason === "string" ? result.databaseVolumeQuotaReason : "",
    };
  } catch (error) {
    const reason = `Quota helper unavailable: ${(error as Error).message}`;
    return { persistentVolumeQuotaSupported: false, persistentVolumeQuotaReason: reason, databaseVolumeQuotaSupported: false, databaseVolumeQuotaReason: reason };
  }
}

export async function applyPersistentVolumeQuota(serviceId: string, scheduleId: string, bytes: number, inodes: number): Promise<void> {
  await request("/v1/apply", { serviceId, scheduleId, bytes, inodes });
}

export async function clearPersistentVolumeQuota(serviceId: string, scheduleId: string): Promise<void> {
  await request("/v1/clear", { serviceId, scheduleId });
}

/**
 * Give a service's persistent volume to the container's user. Bind mounts, unlike Docker named
 * volumes, are not chowned to the image user, so a container that does not run as the agent account
 * (e.g. an image with no USER, which runs as root) cannot write its own volume. The root helper owns
 * the chown; the path is validated against the agent state directory inside the helper.
 */
export async function chownPersistentVolume(serviceId: string, scheduleId: string, uid: number, gid: number): Promise<void> {
  await request("/v1/chown", { serviceId, scheduleId, uid, gid });
}

export async function applyMinecraftDataQuota(serverId: string, bytes: number, inodes = 10_000_000): Promise<void> {
  // XFS project assignment walks the existing world directory and can take
  // several minutes for large worlds; the helper itself caps that work at 120s.
  await request("/v1/minecraft/apply", { serverId, bytes, inodes }, 150_000);
}

export async function clearMinecraftDataQuota(serverId: string): Promise<void> {
  await request("/v1/minecraft/clear", { serverId }, 40_000);
}

export async function applyDatabaseVolumeQuota(ownerType: "database" | "database_server", ownerId: string, bytes: number, inodes = 10_000_000): Promise<void> {
  await request("/v1/database/apply", { ownerType, ownerId, bytes, inodes }, 150_000);
}

export async function clearDatabaseVolumeQuota(ownerType: "database" | "database_server", ownerId: string): Promise<void> {
  await request("/v1/database/clear", { ownerType, ownerId }, 40_000);
}

export async function minecraftDataQuotaUsage(serverId: string): Promise<{ initialized: boolean; usedBytes?: number; inodeCount?: number }> {
  const result = await request("/v1/minecraft/usage", { serverId }, 15_000);
  if (result.initialized !== true) return { initialized: false };
  if (!Number.isSafeInteger(result.usedBytes) || Number(result.usedBytes) < 0
    || !Number.isSafeInteger(result.inodeCount) || Number(result.inodeCount) < 0) {
    throw new Error("Quota helper returned invalid Minecraft usage values.");
  }
  return { initialized: true, usedBytes: Number(result.usedBytes), inodeCount: Number(result.inodeCount) };
}
