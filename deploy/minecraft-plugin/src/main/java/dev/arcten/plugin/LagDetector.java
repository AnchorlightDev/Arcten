package dev.arcten.plugin;

import java.util.Arrays;

/**
 * Decides when a server is lagging, from how long its ticks take. A tick should take 50 ms at most.
 * It says so once, and then keeps quiet for a while: a server that is always slow would otherwise
 * spend its time writing reports.
 */
final class LagDetector {
    enum Kind { FREEZE, SLOW }

    /** One tick this long is a freeze that players notice. */
    static final double FREEZE_MS = 1000;
    /** Ticks that take this long on average leave 16 a second or fewer. */
    static final double SLOW_MS = 62.5;
    /** How many ticks the average is taken over: 10 seconds on a healthy server. */
    static final int WINDOW = 200;
    /** Starting up is always slow. */
    static final long WARM_UP_MS = 3 * 60_000;
    static final long QUIET_MS = 20 * 60_000;

    private final double[] ticks = new double[WINDOW];
    private final long startedAt;
    private int count;
    private long quietUntil;

    LagDetector(long now) {
        startedAt = now;
    }

    /** Count a tick. Returns what kind of lag has just been found, or null. */
    Kind tick(double ms, long now) {
        if (now - startedAt < WARM_UP_MS) return null;
        ticks[count++ % WINDOW] = ms;
        Kind kind = ms >= FREEZE_MS ? Kind.FREEZE : count >= WINDOW && average() >= SLOW_MS ? Kind.SLOW : null;
        if (kind == null || now < quietUntil) return null;
        quiet(now);
        return kind;
    }

    /** A report is being made, so don't start another for a while. */
    void quiet(long now) {
        quietUntil = now + QUIET_MS;
        count = 0;
    }

    double average() {
        int n = Math.min(count, WINDOW);
        return n == 0 ? 0 : Arrays.stream(ticks, 0, n).sum() / n;
    }

    double worst() {
        return Arrays.stream(ticks, 0, Math.min(count, WINDOW)).max().orElse(0);
    }
}
