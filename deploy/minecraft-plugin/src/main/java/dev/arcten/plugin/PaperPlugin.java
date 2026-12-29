package dev.arcten.plugin;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.audience.Audience;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.command.ConsoleCommandSender;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

/** The plugin on Paper and its forks, such as Purpur. */
public final class PaperPlugin extends JavaPlugin {
    private Countdown countdown;
    /** Null on a server that doesn't report its ticks. */
    private LagWatch lag;

    @Override
    public void onEnable() {
        countdown = new Countdown(this::online, System::currentTimeMillis);
        try {
            lag = new LagWatch(this);
            getServer().getPluginManager().registerEvents(lag, this);
            lag.start();
        } catch (LinkageError notPaper) {
            lag = null;
        }
        getServer().getScheduler().runTaskTimer(this, countdown::tick, 20L, 20L);
        getServer().getScheduler().runTaskTimer(this, () -> {
            String json = status();
            getServer().getScheduler().runTaskAsynchronously(this, () -> Status.write(json));
        }, 100L, 600L); // 5 seconds after the start, then every 30
    }

    @Override
    public void onDisable() {
        if (countdown != null) countdown.hide();
        if (lag != null) lag.stop();
        Status.clear();
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        // Arcten uses the console. Nobody in the game can start or stop a countdown, operators included.
        sender.sendMessage(sender instanceof ConsoleCommandSender ? answer(args) : "This command only works from the console.");
        return true;
    }

    private String answer(String[] args) {
        if (lag != null && args.length == 1 && args[0].equals("report")) return lag.ask();
        return Commands.run(countdown, version(), args);
    }

    private Map<UUID, Audience> online() {
        Map<UUID, Audience> players = new HashMap<>();
        for (Player p : getServer().getOnlinePlayers()) players.put(p.getUniqueId(), p);
        return players;
    }

    private String version() {
        return getDescription().getVersion();
    }

    private String status() {
        double[] tps = null;
        Double mspt = null;
        try {
            tps = getServer().getTPS();
            mspt = getServer().getAverageTickTime();
        } catch (Throwable notPaper) {
            // Arcten shows the rest.
        }
        return Status.json(version(), getServer().getName() + " " + getServer().getMinecraftVersion(), getServer().getOnlinePlayers().size(), spark(), tps, mspt, LagWatch.reports());
    }

    private String spark() {
        if (getServer().getPluginManager().isPluginEnabled("spark")) return "plugin";
        try {
            // Part of Paper since 1.21.
            Class.forName("io.papermc.paper.SparksFly", false, getServer().getClass().getClassLoader());
            return "included";
        } catch (ClassNotFoundException | LinkageError e) {
            return "missing";
        }
    }
}
