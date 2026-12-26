package dev.arcten.plugin;

import java.util.Arrays;

/** What Arcten types into the console: arcten restart, now, cancel and status. The same on Paper and Velocity. Paper also has report. */
final class Commands {
    private static final String USAGE = "Use: arcten status, arcten restart <seconds left> <seconds in all> [reason], arcten now, arcten cancel, or arcten report (Paper only).";

    private Commands() {}

    /** Carry out a command and return the line to answer with. */
    static String run(Countdown countdown, String version, String[] args) {
        switch (args.length == 0 ? "" : args[0]) {
            case "restart": {
                if (args.length < 3) return USAGE;
                int left, total;
                try {
                    left = Integer.parseInt(args[1]);
                    total = Integer.parseInt(args[2]);
                } catch (NumberFormatException e) {
                    return USAGE;
                }
                if (left < 1 || left > Countdown.MAX_SECONDS || total < 1 || total > Countdown.MAX_SECONDS) return "A countdown is between 1 second and an hour.";
                countdown.start(left, total, String.join(" ", Arrays.copyOfRange(args, 3, args.length)));
                return "Counting down to a restart.";
            }
            case "now":
                countdown.now();
                return "Players were told the server is restarting.";
            case "cancel":
                return countdown.cancel() ? "The countdown was cancelled." : "No countdown was running.";
            case "status":
                return "Arcten " + version + " is running." + (countdown.running() ? " A restart is counting down." : "");
            default:
                return USAGE;
        }
    }
}
