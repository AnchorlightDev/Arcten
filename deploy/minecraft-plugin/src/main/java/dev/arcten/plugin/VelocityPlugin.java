package dev.arcten.plugin;

import com.google.inject.Inject;
import com.velocitypowered.api.command.CommandManager;
import com.velocitypowered.api.command.SimpleCommand;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.event.proxy.ProxyShutdownEvent;
import com.velocitypowered.api.plugin.PluginContainer;
import com.velocitypowered.api.proxy.ConsoleCommandSource;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import java.time.Duration;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.audience.Audience;
import net.kyori.adventure.text.Component;

/** The plugin on a Velocity proxy. A countdown here reaches players on every server behind it. */
public final class VelocityPlugin {
    private final ProxyServer proxy;
    private final String version;
    private final Countdown countdown;

    @Inject
    public VelocityPlugin(ProxyServer proxy, PluginContainer self) {
        this.proxy = proxy;
        this.version = self.getDescription().getVersion().orElse("?");
        this.countdown = new Countdown(this::online, System::currentTimeMillis);
    }

    @Subscribe
    public void onStart(ProxyInitializeEvent event) {
        CommandManager commands = proxy.getCommandManager();
        commands.register(commands.metaBuilder("arcten").build(), new SimpleCommand() {
            @Override
            public void execute(Invocation call) {
                call.source().sendMessage(Component.text(Commands.run(countdown, version, call.arguments())));
            }

            @Override
            public boolean hasPermission(Invocation call) {
                // Only the console, so for players the command doesn't exist.
                return call.source() instanceof ConsoleCommandSource;
            }
        });
        proxy.getScheduler().buildTask(this, countdown::tick).repeat(Duration.ofSeconds(1)).schedule();
        proxy.getScheduler().buildTask(this, () -> Status.write(Status.json(version, proxy.getVersion().getName() + " " + proxy.getVersion().getVersion(),
                proxy.getPlayerCount(), proxy.getPluginManager().isLoaded("spark") ? "plugin" : "missing", null, null, Collections.emptyList())))
                .delay(Duration.ofSeconds(5)).repeat(Duration.ofSeconds(30)).schedule();
    }

    @Subscribe
    public void onStop(ProxyShutdownEvent event) {
        Status.clear();
    }

    private Map<UUID, Audience> online() {
        Map<UUID, Audience> players = new HashMap<>();
        for (Player p : proxy.getAllPlayers()) players.put(p.getUniqueId(), p);
        return players;
    }
}
