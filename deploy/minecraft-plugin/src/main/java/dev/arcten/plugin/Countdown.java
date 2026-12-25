package dev.arcten.plugin;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import net.kyori.adventure.audience.Audience;
import net.kyori.adventure.bossbar.BossBar;
import net.kyori.adventure.text.Component;

/**
 * A restart countdown: chat messages at set moments, and a boss bar that counts every second.
 *
 * It only tells players. Arcten restarts the server, and says when through the console. The bar is never
 * saved in the world, so nothing is left behind if the server stops part way.
 */
final class Countdown {
    /** Players are told in chat when this many seconds are left, and once at the start. */
    private static final int[] STEPS = {1800, 900, 600, 300, 120, 60, 30, 10};
    /** Arcten repeats the command during a countdown. The time only moves when it is out by more than this. */
    private static final long SLACK_MS = 5_000;
    /** The restart should have come by now. The bar goes, so players aren't left looking at it. */
    private static final long OVERDUE_MS = 60_000;
    static final int MAX_SECONDS = 3600;
    private static final int MAX_REASON = 80;

    private final Supplier<Map<UUID, ? extends Audience>> online;
    private final LongSupplier clock;
    private final Map<UUID, Audience> shown = new HashMap<>();
    private BossBar bar;
    private long endsAt;
    private int total;
    /** Seconds that were left when players were last told in chat. */
    private int told;

    Countdown(Supplier<Map<UUID, ? extends Audience>> online, LongSupplier clock) {
        this.online = online;
        this.clock = clock;
    }

    /** Start a countdown, or correct the time of the one that is running. */
    synchronized void start(int remaining, int total, String reason) {
        long end = clock.getAsLong() + remaining * 1000L;
        if (bar != null) {
            if (Math.abs(end - endsAt) > SLACK_MS) endsAt = end;
            tick();
            return;
        }
        endsAt = end;
        this.total = Math.max(total, remaining);
        // The command takes a moment to arrive. Players hear the time that was asked for, "5 minutes".
        told = this.total - remaining <= 20 ? this.total : remaining;
        String why = clean(reason);
        say("Server restarting in " + words(told) + "." + (why.isEmpty() ? "" : " Reason: " + why));
        bar = BossBar.bossBar(Component.empty(), 1f, BossBar.Color.YELLOW, BossBar.Overlay.PROGRESS);
        tick();
    }

    /** Called every second. */
    synchronized void tick() {
        if (bar == null) return;
        long left = endsAt - clock.getAsLong();
        if (left < -OVERDUE_MS) {
            hide();
            return;
        }
        int seconds = (int) Math.max(0, (left + 999) / 1000);
        int step = told;
        for (int s : STEPS) if (s >= seconds && s < step) step = s;
        if (step < told && seconds > 0) {
            told = step;
            say("Server restarting in " + words(step) + ".");
        }
        bar.name(Component.text(seconds > 0 ? "Restart in " + clockText(seconds) : "Restarting now"));
        bar.progress(Math.max(0f, Math.min(1f, seconds / (float) total)));
        if (seconds <= 60) bar.color(BossBar.Color.RED);

        // Players who joined since the last second see it too.
        Map<UUID, ? extends Audience> now = online.get();
        for (Iterator<UUID> it = shown.keySet().iterator(); it.hasNext(); ) if (!now.containsKey(it.next())) it.remove();
        now.forEach((id, player) -> {
            // A player who left and came back is a new audience under the same id.
            if (shown.put(id, player) != player) player.showBossBar(bar);
        });
    }

    /** The restart is about to happen. */
    synchronized void now() {
        hide();
        say("Server restarting now.");
    }

    synchronized boolean cancel() {
        boolean running = bar != null;
        hide();
        if (running) say("The restart was cancelled.");
        return running;
    }

    synchronized boolean running() {
        return bar != null;
    }

    synchronized void hide() {
        if (bar == null) return;
        for (Audience player : online.get().values()) player.hideBossBar(bar);
        shown.clear();
        bar = null;
    }

    private void say(String text) {
        Component message = Component.text(text);
        for (Audience player : online.get().values()) player.sendMessage(message);
    }

    static String words(int seconds) {
        if (seconds >= 60) {
            int minutes = Math.round(seconds / 60f);
            return minutes + (minutes == 1 ? " minute" : " minutes");
        }
        return seconds + (seconds == 1 ? " second" : " seconds");
    }

    private static String clockText(int seconds) {
        return seconds / 60 + ":" + (seconds % 60 < 10 ? "0" : "") + seconds % 60;
    }

    static String clean(String reason) {
        String text = reason.replaceAll("[\\p{Cntrl}\u00a7]+", " ").replaceAll("\\s+", " ").trim();
        return text.length() > MAX_REASON ? text.substring(0, MAX_REASON) : text;
    }
}
