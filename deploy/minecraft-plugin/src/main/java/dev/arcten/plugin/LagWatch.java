package dev.arcten.plugin;

import com.destroystokyo.paper.event.server.ServerTickEndEvent;
import com.destroystokyo.paper.event.server.ServerTickStartEvent;
import java.io.IOException;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Chunk;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Entity;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Watches for lag on Paper. When it finds some, it writes down where players, entities and block entities
 * are and what the main thread was doing, and has spark save its profile of the last hour. Both go in
 * plugins/Arcten/lag, where Arcten fetches them. spark's upload to its website is never used, so nothing leaves the server.
 */
final class LagWatch implements Listener {
    private static final Path FOLDER = Paths.get("plugins", "Arcten", "lag");
    private static final Path SPARK_FOLDER = Paths.get("plugins", "spark");
    private static final int KEEP = 5;
    private static final long MAX_PROFILE_BYTES = 40L * 1024 * 1024;
    /** Looking at every block entity takes time on the server's main thread, so it stops after this long. */
    private static final long MAX_LOOK_NANOS = 40_000_000;

    private final JavaPlugin plugin;
    private final LagDetector detector = new LagDetector(System.currentTimeMillis());
    /** Where players were 5 to 10 seconds ago, to tell how fast they move. */
    private Map<UUID, Seen> before = new HashMap<>(), latest = new HashMap<>();
    private long lastStart, gcAtStart, gcTenSecondsAgo, gcLately;
    private double lastDuration;
    private boolean playersOn;
    private volatile boolean busy;
    private final MainThreadWatch watch = new MainThreadWatch(Thread.currentThread());
    /** What the main thread was doing during the lag that is being reported. */
    private StackTree stacks;

    private static final class Seen {
        final Location at;
        final long time = System.currentTimeMillis();

        Seen(Location at) {
            this.at = at;
        }
    }

    LagWatch(JavaPlugin plugin) {
        this.plugin = plugin;
        plugin.getServer().getScheduler().runTaskTimer(plugin, () -> {
            before = latest;
            latest = new HashMap<>();
            for (Player p : plugin.getServer().getOnlinePlayers()) latest.put(p.getUniqueId(), new Seen(p.getLocation()));
        }, 100L, 100L);
        plugin.getServer().getScheduler().runTaskTimer(plugin, () -> {
            long gc = gcMillis();
            gcLately = gc - gcTenSecondsAgo;
            gcTenSecondsAgo = gc;
        }, 200L, 200L);
        gcTenSecondsAgo = gcMillis();
    }

    void start() {
        watch.start();
    }

    void stop() {
        watch.stop();
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onTickEnd(ServerTickEndEvent e) {
        lastDuration = e.getTickDuration();
    }

    /** The tick before this one is over, along with whatever ran between the two. */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onTickStart(ServerTickStartEvent e) {
        long now = System.nanoTime(), gc = gcMillis();
        StackTree seen = watch.nextTick();
        boolean on = !plugin.getServer().getOnlinePlayers().isEmpty();
        if (lastStart != 0) {
            // Work done between ticks counts too. An empty server may be paused, which isn't lag.
            double ms = on && playersOn ? Math.max(lastDuration, (now - lastStart) / 1e6 - 50) : lastDuration;
            double average = detector.average(), worst = Math.max(ms, detector.worst());
            LagDetector.Kind kind = detector.tick(ms, System.currentTimeMillis());
            if (kind == LagDetector.Kind.FREEZE) report("freeze", ms, ms, (long) ms, gc - gcAtStart, 60, seen);
            else if (kind == LagDetector.Kind.SLOW) report("slow", worst, Math.max(average, LagDetector.SLOW_MS), 10_000, gcLately, 400, null);
        }
        lastStart = now;
        gcAtStart = gc;
        lastDuration = 0;
        playersOn = on;
    }

    /** Someone asked for a report. Returns the line to answer with. */
    String ask() {
        if (busy) return "A lag report is already being made.";
        detector.quiet(System.currentTimeMillis());
        report("asked", 0, plugin.getServer().getAverageTickTime(), 5 * 60_000, 0, 1, null);
        return "Making a lag report. It takes up to a minute.";
    }

    /**
     * @param lasted how long ago the lag began, in milliseconds
     * @param wait ticks to wait before spark is asked, so that its profile has all of it
     * @param seen what the main thread was doing, or null to look at it from now until spark is asked
     */
    private void report(String kind, double worst, double average, long lasted, long gc, int wait, StackTree seen) {
        if (busy) return;
        busy = true;
        stacks = seen;
        if (seen == null) watch.record();
        long now = System.currentTimeMillis();
        String id = Long.toString(now);
        String scene;
        try {
            scene = scene();
        } catch (RuntimeException e) {
            scene = ",\"online\":" + plugin.getServer().getOnlinePlayers().size();
        }
        StringBuilder b = new StringBuilder(2048).append("{\"v\":1,\"id\":").append(Status.quote(id)).append(",\"kind\":").append(Status.quote(kind))
                .append(",\"at\":").append(now - lasted).append(",\"worstMs\":").append(Status.num(worst)).append(",\"averageMs\":").append(Status.num(average))
                .append(",\"gcMs\":").append(Math.max(0, gc)).append(scene);
        plugin.getServer().getScheduler().runTaskLater(plugin, () -> askSpark(id, b), wait);
    }

    // --- spark ---

    private void askSpark(String id, StringBuilder report) {
        // Lag that is still going on counts up to here.
        report.append(",\"end\":").append(System.currentTimeMillis());
        if (stacks == null) stacks = watch.recorded();
        StringBuffer answer = new StringBuffer();
        CommandSender sender = plugin.getServer().createCommandSender(line -> answer.append(PlainTextComponentSerializer.plainText().serialize(line)).append('\n'));
        if (!spark(sender, "info")) {
            finish(id, report, "spark isn't on this server.");
            return;
        }
        plugin.getServer().getScheduler().runTaskLater(plugin, () -> {
            String text = answer.toString();
            long asked = System.currentTimeMillis();
            if (text.contains("in the background")) {
                // Saves the last hour, and starts the background profiler again.
                spark(sender, "stop --save-to-file");
                waitForProfile(id, report, asked, 60);
            } else if (text.contains("isn't running")) {
                // No history to look back on, so this only shows lag that is still going on.
                spark(sender, "start --timeout 30 --save-to-file");
                waitForProfile(id, report, asked, 90);
            } else {
                finish(id, report, text.contains("already running") ? "Someone was profiling with spark at the time, so their profile was left alone." : "spark didn't answer.");
            }
        }, 40);
    }

    private boolean spark(CommandSender sender, String what) {
        try {
            return plugin.getServer().dispatchCommand(sender, "spark profiler " + what);
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** spark saves in its own time. The file is ours once its size stays the same for a second. */
    private void waitForProfile(String id, StringBuilder report, long asked, int seconds) {
        long[] size = {-1};
        int[] left = {seconds};
        plugin.getServer().getScheduler().runTaskTimerAsynchronously(plugin, task -> {
            try {
                Path file = newestProfile(asked);
                long now = file == null ? -1 : Files.size(file);
                if (file != null && now > 0 && now == size[0]) {
                    task.cancel();
                    if (now > MAX_PROFILE_BYTES) {
                        Files.delete(file);
                        finish(id, report, "spark's profile was too big to use.");
                        return;
                    }
                    Files.createDirectories(FOLDER);
                    Files.move(file, FOLDER.resolve(id + ".sparkprofile"), StandardCopyOption.REPLACE_EXISTING);
                    finish(id, report, null);
                    return;
                }
                size[0] = now;
            } catch (IOException e) {
                size[0] = -1;
            }
            if (--left[0] <= 0) {
                task.cancel();
                finish(id, report, "spark didn't save a profile.");
            }
        }, 20L, 20L);
    }

    private static Path newestProfile(long since) throws IOException {
        if (!Files.isDirectory(SPARK_FOLDER)) return null;
        try (Stream<Path> files = Files.list(SPARK_FOLDER)) {
            // File times can be a second behind.
            return files.filter(f -> f.getFileName().toString().matches("profile-.*\\.sparkprofile") && f.toFile().lastModified() >= since - 1500)
                    .max(Comparator.comparingLong(f -> f.toFile().lastModified())).orElse(null);
        }
    }

    private void finish(String id, StringBuilder report, String problem) {
        report.append(",\"profile\":").append(problem == null).append(",\"note\":").append(problem == null ? "null" : Status.quote(problem)).append('}');
        StackTree seen = stacks;
        plugin.getServer().getScheduler().runTaskAsynchronously(plugin, () -> {
            try {
                if (seen != null && !seen.isEmpty()) report.insert(report.length() - 1, ",\"stacks\":" + seen.json(plugins()));
                Files.createDirectories(FOLDER);
                Path tmp = FOLDER.resolve(id + ".tmp");
                Files.write(tmp, report.toString().getBytes(StandardCharsets.UTF_8));
                Files.move(tmp, FOLDER.resolve(id + ".json"), StandardCopyOption.REPLACE_EXISTING);
                List<String> ids = reports();
                for (String old : ids.subList(Math.min(KEEP, ids.size()), ids.size())) {
                    Files.deleteIfExists(FOLDER.resolve(old + ".json"));
                    Files.deleteIfExists(FOLDER.resolve(old + ".sparkprofile"));
                }
            } catch (IOException e) {
                plugin.getLogger().warning("A lag report couldn't be saved: " + e.getMessage());
            }
            busy = false;
        });
    }

    /** Every plugin's name by the name of its class loader, which Paper names after the jar. */
    private Map<String, String> plugins() {
        Map<String, String> names = new HashMap<>();
        for (Plugin p : plugin.getServer().getPluginManager().getPlugins()) {
            String loader = p.getClass().getClassLoader().getName();
            if (loader != null) names.put(loader, p.getName());
        }
        return names;
    }

    /** The reports there are, newest first. */
    static List<String> reports() {
        try (Stream<Path> files = Files.list(FOLDER)) {
            return files.map(f -> f.getFileName().toString()).filter(n -> n.matches("\\d{13}\\.json")).map(n -> n.substring(0, 13))
                    .sorted(Comparator.reverseOrder()).collect(Collectors.toCollection(ArrayList::new));
        } catch (IOException e) {
            return Collections.emptyList();
        }
    }

    // --- What was where ---

    private static final class Spot {
        final World world;
        final int x, z;
        int entities, blockEntities;
        final Map<String, Integer> types = new HashMap<>();

        Spot(World world, int x, int z) {
            this.world = world;
            this.x = x;
            this.z = z;
        }

        void add(String type) {
            types.merge(type, 1, Integer::sum);
        }
    }

    private String scene() {
        Map<String, Spot> spots = new HashMap<>();
        int entities = 0, chunks = 0;
        long until = System.nanoTime() + MAX_LOOK_NANOS;
        for (World world : plugin.getServer().getWorlds()) {
            for (Entity e : world.getEntities()) {
                if (e instanceof Player) continue;
                entities++;
                Location at = e.getLocation();
                Spot s = spot(spots, world, at.getBlockX() >> 4, at.getBlockZ() >> 4);
                s.entities++;
                s.add(e.getType().name());
            }
            for (Chunk c : world.getLoadedChunks()) {
                chunks++;
                if (System.nanoTime() > until) continue;
                org.bukkit.block.BlockState[] found = c.getTileEntities(false);
                if (found.length == 0) continue;
                Spot s = spot(spots, world, c.getX(), c.getZ());
                s.blockEntities += found.length;
                for (org.bukkit.block.BlockState state : found) s.add(state.getType().name());
            }
        }
        // The fullest chunks of each sort.
        Set<Spot> busiest = new LinkedHashSet<>();
        spots.values().stream().filter(s -> s.entities > 0).sorted(Comparator.comparingInt((Spot s) -> -s.entities)).limit(5).forEach(busiest::add);
        spots.values().stream().filter(s -> s.blockEntities > 0).sorted(Comparator.comparingInt((Spot s) -> -s.blockEntities)).limit(5).forEach(busiest::add);

        StringBuilder b = new StringBuilder(2048);
        b.append(",\"online\":").append(plugin.getServer().getOnlinePlayers().size()).append(",\"entities\":").append(entities).append(",\"chunks\":").append(chunks);
        b.append(",\"busiest\":[").append(busiest.stream().map(s -> "{\"world\":" + Status.quote(s.world.getName()) + ",\"x\":" + (s.x * 16 + 8) + ",\"z\":" + (s.z * 16 + 8)
                + ",\"entities\":" + s.entities + ",\"blockEntities\":" + s.blockEntities + ",\"types\":{" + s.types.entrySet().stream()
                        .sorted(Map.Entry.<String, Integer>comparingByValue().reversed()).limit(4).map(t -> Status.quote(t.getKey()) + ":" + t.getValue()).collect(Collectors.joining(","))
                + "}}").collect(Collectors.joining(","))).append(']');
        b.append(",\"players\":[").append(plugin.getServer().getOnlinePlayers().stream().limit(100).map(this::player).collect(Collectors.joining(","))).append(']');
        return b.toString();
    }

    private static Spot spot(Map<String, Spot> spots, World world, int x, int z) {
        return spots.computeIfAbsent(world.getName() + "/" + x + "/" + z, k -> new Spot(world, x, z));
    }

    private String player(Player p) {
        Location at = p.getLocation();
        Seen seen = before.getOrDefault(p.getUniqueId(), latest.get(p.getUniqueId()));
        double speed = 0;
        if (seen != null && at.getWorld().equals(seen.at.getWorld())) {
            double seconds = Math.max(1, (System.currentTimeMillis() - seen.time) / 1000.0);
            speed = Math.hypot(at.getX() - seen.at.getX(), at.getZ() - seen.at.getZ()) / seconds;
        }
        return "{\"name\":" + Status.quote(p.getName()) + ",\"world\":" + Status.quote(at.getWorld().getName()) + ",\"x\":" + at.getBlockX() + ",\"y\":" + at.getBlockY()
                + ",\"z\":" + at.getBlockZ() + ",\"speed\":" + Status.num(speed) + "}";
    }

    /** Time the server has stood still to free memory. Collectors that work alongside the server aren't counted. */
    private static long gcMillis() {
        long total = 0;
        for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
            if (!gc.getName().matches(".*(Concurrent|Cycles).*")) total += Math.max(0, gc.getCollectionTime());
        }
        return total;
    }
}
