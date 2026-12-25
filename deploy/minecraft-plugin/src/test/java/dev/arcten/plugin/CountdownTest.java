package dev.arcten.plugin;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.audience.Audience;
import net.kyori.adventure.audience.MessageType;
import net.kyori.adventure.bossbar.BossBar;
import net.kyori.adventure.identity.Identity;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.TextComponent;
import org.junit.jupiter.api.Test;

class CountdownTest {
    private static final class FakePlayer implements Audience {
        final List<String> chat = new ArrayList<>();
        BossBar bar;
        int shows;

        @Override
        public void sendMessage(Identity source, Component message, MessageType type) {
            chat.add(((TextComponent) message).content());
        }

        @Override
        public void showBossBar(BossBar b) {
            bar = b;
            shows++;
        }

        @Override
        public void hideBossBar(BossBar b) {
            bar = null;
        }
    }

    private final Map<UUID, Audience> online = new HashMap<>();
    private long time = 1_000_000;
    private final Countdown countdown = new Countdown(() -> online, () -> time);

    private FakePlayer join() {
        FakePlayer p = new FakePlayer();
        online.put(UUID.randomUUID(), p);
        return p;
    }

    private void pass(int seconds) {
        for (int i = 0; i < seconds; i++) {
            time += 1000;
            countdown.tick();
        }
    }

    private String title(FakePlayer p) {
        return ((TextComponent) p.bar.name()).content();
    }

    private String run(String line) {
        return Commands.run(countdown, "1.0.0", line.split(" "));
    }

    @Test
    void countsDownInChatAndOnTheBar() {
        FakePlayer p = join();
        run("restart 117 120 plugin updates");
        assertEquals(List.of("Server restarting in 2 minutes. Reason: plugin updates"), p.chat);
        assertEquals("Restart in 1:57", title(p));
        assertEquals(BossBar.Color.YELLOW, p.bar.color());
        pass(57);
        assertEquals("Restart in 1:00", title(p));
        assertEquals(BossBar.Color.RED, p.bar.color());
        assertEquals(0.5f, p.bar.progress());
        FakePlayer late = join();
        pass(50);
        assertEquals("Restart in 0:10", title(late));
        assertEquals(List.of("Server restarting in 2 minutes. Reason: plugin updates", "Server restarting in 1 minute.", "Server restarting in 30 seconds.", "Server restarting in 10 seconds."), p.chat);
        assertEquals(1, p.shows);
        run("now");
        assertNull(p.bar);
        assertEquals("Server restarting now.", p.chat.get(4));
    }

    @Test
    void repeatingTheCommandOnlyCorrectsTheTime() {
        FakePlayer p = join();
        run("restart 300 300");
        pass(100);
        run("restart 198 300");
        assertEquals("Restart in 3:20", title(p));
        run("restart 60 300");
        assertEquals("Restart in 1:00", title(p));
        assertEquals(2, p.chat.size());
        assertEquals("Server restarting in 1 minute.", p.chat.get(1));
    }

    @Test
    void showsTheBarAgainToSomeoneWhoRejoins() {
        UUID id = UUID.randomUUID();
        FakePlayer first = new FakePlayer(), second = new FakePlayer();
        online.put(id, first);
        run("restart 60 60");
        online.put(id, second);
        pass(1);
        assertEquals("Restart in 0:59", title(second));
    }

    @Test
    void goesAwayWhenCancelledOrWhenTheRestartNeverComes() {
        FakePlayer p = join();
        assertEquals("No countdown was running.", run("cancel"));
        assertTrue(p.chat.isEmpty());
        run("restart 60 60");
        assertTrue(run("status").contains("counting down"));
        run("cancel");
        assertNull(p.bar);
        assertEquals("The restart was cancelled.", p.chat.get(1));
        run("restart 60 60");
        pass(60);
        assertEquals("Restarting now", title(p));
        pass(61);
        assertNull(p.bar);
        assertFalse(countdown.running());
    }

    @Test
    void refusesWhatItCantUse() {
        for (String bad : new String[] {"restart", "restart x 5", "restart 0 60", "restart 60 99999", "restart -5 60", "nonsense", ""}) run(bad);
        assertFalse(countdown.running());
        assertEquals("a b", Countdown.clean(" a \n\u00a7 b "));
        assertEquals(80, Countdown.clean("x".repeat(200)).length());
        assertEquals("\"a\\\"b\\\\ c\"", Status.quote("a\"b\\\nc"));
    }
}
