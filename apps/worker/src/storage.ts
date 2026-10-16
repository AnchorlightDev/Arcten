const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** Preserve minimum host headroom when scheduling ephemeral or recovery work. */
export function diskSafetyReserveBytes(totalBytes?: number | null) {
  if (totalBytes == null || !Number.isFinite(totalBytes) || totalBytes <= 0) return 512 * MiB;
  return Math.min(4 * GiB, Math.max(512 * MiB, Math.ceil(totalBytes * 0.05)));
}
