package dev.arcten.metrics;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.util.Locale;
import org.bukkit.Server;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Arcten Metrics: writes the server's tick health to .arcten/metrics.json every five seconds, so the
 * Arcten agent can read TPS and MSPT without running commands in the console.
 *
 * Uses Paper's own API (getTPS, getTickTimes), which Paper and its forks (Purpur, Pufferfish) provide.
 * It sends nothing over the network and changes nothing in the game. Arcten installs and updates it.
 */
public final class ArctenMetrics extends JavaPlugin {
    private static final long PERIOD_TICKS = 100L; // 5 seconds at 20 TPS
    private final Path out = Paths.get(".arcten", "metrics.json");

    @Override
    public void onEnable() {
        final Server server = getServer();
        server.getScheduler().runTaskTimer(this, new Runnable() {
            @Override
            public void run() {
                final String json;
                try {
                    json = snapshot(server);
                } catch (Throwable unsupported) {
                    return; // Not Paper (no getTPS / getTickTimes): nothing to report.
                }
                server.getScheduler().runTaskAsynchronously(ArctenMetrics.this, new Runnable() {
                    @Override
                    public void run() {
                        write(json);
                    }
                });
            }
        }, PERIOD_TICKS, PERIOD_TICKS);
    }

    static String snapshot(Server server) {
        double[] tps = server.getTPS();
        long[] ticks = server.getTickTimes();
        double[] ms = new double[ticks.length];
        int n = 0;
        for (long t : ticks) if (t > 0) ms[n++] = t / 1_000_000.0;
        ms = Arrays.copyOf(ms, n);
        Arrays.sort(ms);
        double sum = 0;
        for (double v : ms) sum += v;
        StringBuilder b = new StringBuilder(256);
        b.append("{\"v\":1,\"at\":").append(System.currentTimeMillis());
        b.append(",\"tps\":[").append(num(tps.length > 0 ? tps[0] : -1)).append(',')
                .append(num(tps.length > 1 ? tps[1] : -1)).append(',')
                .append(num(tps.length > 2 ? tps[2] : -1)).append(']');
        if (n > 0) {
            b.append(",\"mspt\":{\"mean\":").append(num(sum / n))
                    .append(",\"min\":").append(num(ms[0]))
                    .append(",\"median\":").append(num(percentile(ms, 0.5)))
                    .append(",\"p95\":").append(num(percentile(ms, 0.95)))
                    .append(",\"max\":").append(num(ms[n - 1]))
                    .append(",\"samples\":").append(n).append('}');
        }
        return b.append('}').toString();
    }

    private static double percentile(double[] sorted, double p) {
        int i = (int) Math.ceil(p * sorted.length) - 1;
        return sorted[Math.max(0, Math.min(sorted.length - 1, i))];
    }

    private static String num(double v) {
        if (Double.isNaN(v) || Double.isInfinite(v)) return "-1";
        return String.format(Locale.ROOT, "%.3f", v);
    }

    private void write(String json) {
        try {
            Files.createDirectories(out.getParent());
            Path tmp = out.resolveSibling("metrics.json.tmp");
            Files.write(tmp, json.getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(tmp, out, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, out, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException ignored) {
            // The agent treats a stale file as "no data"; never spam the console about it.
        }
    }
}
