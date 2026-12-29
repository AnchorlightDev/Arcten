package dev.arcten.plugin;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** What a thread was doing over a stretch of time: every method that was running, by which method called it, and for how long. */
final class StackTree {
    private static final int MAX_DEPTH = 250;
    private static final int MAX_NODES = 60_000;
    /** The report has to stay small enough for Arcten to fetch, along with the players and places in it. */
    private static final int MAX_JSON = 70_000;

    private static final class Node {
        long nanos;
        Map<String, Node> calls;
        final StackTraceElement frame;

        Node(StackTraceElement frame) {
            this.frame = frame;
        }
    }

    private final Node root = new Node(null);
    private int nodes;
    /** Time in which nothing in the whole server ran, this watcher included. */
    private long stalled;

    void add(StackTraceElement[] stack, long nanos) {
        root.nanos += nanos;
        Node at = root;
        for (int i = stack.length - 1; i >= Math.max(0, stack.length - MAX_DEPTH); i--) {
            StackTraceElement f = stack[i];
            String key = f.getClassName() + '.' + f.getMethodName();
            if (at.calls == null) at.calls = new LinkedHashMap<>(4);
            Node next = at.calls.get(key);
            if (next == null) {
                if (nodes >= MAX_NODES) return;
                nodes++;
                at.calls.put(key, next = new Node(f));
            }
            next.nanos += nanos;
            at = next;
        }
    }

    void stall(long nanos) {
        stalled += nanos;
    }

    boolean isEmpty() {
        return root.nanos == 0 && stalled == 0;
    }

    /**
     * {"ms", "stalledMs", "frames": [[class, method, plugin or null]], "tree": [[frame, ms, [calls]]]}.
     *
     * @param plugins the plugin behind each class loader, by the loader's name (Paper names it after the jar)
     */
    String json(Map<String, String> plugins) {
        // Small things are left out until it fits. Their time stays with the method that called them.
        String json = "";
        for (double share : new double[] {0.005, 0.01, 0.02, 0.05, 0.1, 0.25}) {
            json = json(plugins, (long) (root.nanos * share));
            if (json.length() <= MAX_JSON) return json;
        }
        return "{\"ms\":" + root.nanos / 1_000_000 + ",\"stalledMs\":" + stalled / 1_000_000 + ",\"frames\":[],\"tree\":[]}";
    }

    private String json(Map<String, String> plugins, long least) {
        Map<String, Integer> index = new LinkedHashMap<>();
        List<String> frames = new ArrayList<>();
        StringBuilder tree = new StringBuilder();
        write(root, least, plugins, index, frames, tree);
        return "{\"ms\":" + root.nanos / 1_000_000 + ",\"stalledMs\":" + stalled / 1_000_000 + ",\"frames\":[" + String.join(",", frames) + "],\"tree\":" + tree + "}";
    }

    private static void write(Node node, long least, Map<String, String> plugins, Map<String, Integer> index, List<String> frames, StringBuilder out) {
        out.append('[');
        boolean first = true;
        if (node.calls != null) {
            for (Map.Entry<String, Node> call : node.calls.entrySet()) {
                Node n = call.getValue();
                if (n.nanos < least) continue;
                Integer frame = index.get(call.getKey());
                if (frame == null) {
                    index.put(call.getKey(), frame = frames.size());
                    String loader = n.frame.getClassLoaderName(), plugin = loader == null ? null : plugins.get(loader);
                    frames.add("[" + Status.quote(n.frame.getClassName()) + "," + Status.quote(n.frame.getMethodName()) + "," + (plugin == null ? "null" : Status.quote(plugin)) + "]");
                }
                if (!first) out.append(',');
                first = false;
                out.append('[').append(frame.intValue()).append(',').append(n.nanos / 1_000_000).append(',');
                write(n, least, plugins, index, frames, out);
                out.append(']');
            }
        }
        out.append(']');
    }
}
