package dev.arcten.plugin;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

class LagDetectorTest {
    private long now = 1_000_000;
    private final LagDetector detector = new LagDetector(now);

    /** Run ticks of one length and return the first lag found. */
    private LagDetector.Kind run(int ticks, double ms) {
        for (int i = 0; i < ticks; i++) {
            now += (long) Math.max(50, ms);
            LagDetector.Kind kind = detector.tick(ms, now);
            if (kind != null) return kind;
        }
        return null;
    }

    @Test
    void ignoresStartingUpAndAHealthyServer() {
        assertNull(detector.tick(9000, now + 10_000));
        now += LagDetector.WARM_UP_MS;
        assertNull(run(5000, 40));
        assertNull(run(3, 700)); // a hiccup
    }

    @Test
    void findsAFreezeOnceUntilTheQuietTimeIsOver() {
        now += LagDetector.WARM_UP_MS;
        assertNull(run(300, 5));
        assertEquals(LagDetector.Kind.FREEZE, run(1, 1500));
        assertNull(run(1, 5000));
        now += LagDetector.QUIET_MS;
        assertEquals(LagDetector.Kind.FREEZE, run(1, 1500));
    }

    @Test
    void findsASlowServerAfterAWhile() {
        now += LagDetector.WARM_UP_MS;
        assertNull(run(LagDetector.WINDOW - 1, 80));
        assertEquals(LagDetector.Kind.SLOW, run(1, 80));
        assertNull(run(1000, 80));
    }
}
