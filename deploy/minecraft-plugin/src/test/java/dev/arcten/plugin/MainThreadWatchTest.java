package dev.arcten.plugin;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

class MainThreadWatchTest {
    private static final long MS = 1_000_000;

    private static long number(String json, String name) {
        Matcher m = Pattern.compile("\"" + name + "\":(\\d+)").matcher(json);
        assertTrue(m.find());
        return Long.parseLong(m.group(1));
    }

    private static void slowPlugin(long ms) throws InterruptedException {
        Thread.sleep(ms);
    }

    @Test
    void seesTheMethodThatHoldsUpATickAndNothingInAHealthyOne() throws Exception {
        MainThreadWatch watch = new MainThreadWatch(Thread.currentThread());
        watch.start();
        try {
            watch.nextTick();
            slowPlugin(40);
            assertTrue(watch.nextTick().json(Map.of()).contains("\"frames\":[]"));
            slowPlugin(900);
            String seen = watch.nextTick().json(Map.of());
            assertTrue(seen.contains("slowPlugin"), seen);
            // All but the first moment of it. A busy test machine may count part of it as a stall.
            long ms = number(seen, "ms") + number(seen, "stalledMs");
            assertTrue(ms >= 500 && ms <= 1000, seen);
            slowPlugin(30);
            assertTrue(watch.nextTick().json(Map.of()).contains("\"frames\":[]"));
            watch.record();
            for (int i = 0; i < 6; i++) {
                slowPlugin(60);
                watch.nextTick();
            }
            assertTrue(watch.recorded().json(Map.of()).contains("slowPlugin"));
        } finally {
            watch.stop();
        }
    }

    @Test
    void knowsWhenTheWholeServerStoodStill() {
        MainThreadWatch watch = new MainThreadWatch(Thread.currentThread());
        watch.nextTick();
        long now = System.nanoTime() + 2000 * MS;
        watch.look(now, 1900 * MS, MainThreadWatch.STEP, 0);
        String seen = watch.nextTick().json(Map.of());
        assertEquals(1875, number(seen, "stalledMs"));
        assertEquals(25, number(seen, "ms"));
    }

    @Test
    void addsUpWhatWasSeenAndNamesThePlugin() {
        StackTree tree = new StackTree();
        StackTraceElement tick = new StackTraceElement("app", null, null, "Server", "tick", null, 1);
        StackTraceElement shop = new StackTraceElement("Shop.jar", null, null, "com.shop.Sync", "run", null, 7);
        for (int i = 0; i < 4; i++) tree.add(new StackTraceElement[] {shop, tick}, 100 * MS);
        tree.add(new StackTraceElement[] {tick}, 100 * MS);
        assertEquals("{\"ms\":500,\"stalledMs\":0,\"frames\":[[\"Server\",\"tick\",null],[\"com.shop.Sync\",\"run\",\"Shop\"]],\"tree\":[[0,500,[[1,400,[]]]]]}", tree.json(Map.of("Shop.jar", "Shop")));
    }

    @Test
    void staysSmallHoweverMuchWasGoingOn() {
        StackTree tree = new StackTree();
        for (int i = 0; i < 3000; i++) {
            StackTraceElement[] stack = new StackTraceElement[300];
            for (int d = 0; d < stack.length; d++) stack[d] = new StackTraceElement("com.example.some.long.name.Class" + (i % 90) + "x" + d, "method" + d, null, 1);
            tree.add(stack, 25 * MS);
        }
        assertTrue(tree.json(Map.of()).length() <= 70_000);
    }
}
