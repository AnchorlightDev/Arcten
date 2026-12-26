package dev.arcten.plugin;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.Locale;
import java.util.stream.Collectors;

/** Writes plugins/Arcten/status.json, which Arcten reads now and then. Nothing is sent over the network. */
final class Status {
    /** The same place on Paper and Velocity, so Arcten needn't know which it is. */
    private static final Path FILE = Paths.get("plugins", "Arcten", "status.json");

    private Status() {}

    /** `lag` names the lag reports that are ready, newest first. `spark` is "included" (part of the server), "plugin" or "missing". `tps` and `mspt` are null on a proxy. */
    static String json(String plugin, String server, int players, String spark, double[] tps, Double mspt, List<String> lag) {
        StringBuilder b = new StringBuilder(256);
        b.append("{\"v\":1,\"at\":").append(System.currentTimeMillis())
                .append(",\"plugin\":").append(quote(plugin))
                .append(",\"server\":").append(quote(server))
                .append(",\"players\":").append(players)
                .append(",\"spark\":").append(quote(spark));
        if (tps != null && tps.length >= 3) b.append(",\"tps\":[").append(num(tps[0])).append(',').append(num(tps[1])).append(',').append(num(tps[2])).append(']');
        if (mspt != null) b.append(",\"mspt\":").append(num(mspt));
        b.append(",\"lag\":[").append(lag.stream().map(Status::quote).collect(Collectors.joining(","))).append(']');
        return b.append('}').toString();
    }

    static synchronized void write(String json) {
        try {
            Files.createDirectories(FILE.getParent());
            Path tmp = FILE.resolveSibling("status.json.tmp");
            Files.write(tmp, json.getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(tmp, FILE, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, FILE, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException ignored) {
            // Arcten treats an old file as "not running". The console is never filled with this.
        }
    }

    /** A stopped server leaves no status behind. */
    static synchronized void clear() {
        try {
            Files.deleteIfExists(FILE);
        } catch (IOException ignored) {
            // It goes out of date by itself.
        }
    }

    static String num(double v) {
        return Double.isNaN(v) || Double.isInfinite(v) ? "0" : String.format(Locale.ROOT, "%.2f", v);
    }

    static String quote(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(' ');
            else b.append(c);
        }
        return b.append('"').toString();
    }
}
