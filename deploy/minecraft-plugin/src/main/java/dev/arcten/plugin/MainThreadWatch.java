package dev.arcten.plugin;

/**
 * Looks at what the server's main thread is doing whenever a tick takes too long, from a thread of its own.
 * spark keeps one total per minute, in which a freeze of a second is easily lost. This sees the freeze itself.
 *
 * It costs next to nothing on a healthy server: the main thread is only looked at once a tick is late.
 */
final class MainThreadWatch implements Runnable {
    private static final long MS = 1_000_000;
    static final long STEP = 25 * MS;
    /** A tick should take 50 ms. One that takes this long may turn into a freeze. */
    static final long LATE = 150 * MS;
    /** Waking up this much too late means that nothing in the server could run. */
    static final long STALL = 40 * MS;
    /** After this long there is plenty to go on, so it looks less often. */
    private static final long LONG = 10_000 * MS;
    private static final long LONG_STEP = 250 * MS;
    /** An empty server can be paused, and then has no next tick. */
    private static final long GIVE_UP = 60_000 * MS;

    private final Thread main;
    private final Thread self;
    private volatile boolean stopped;
    private volatile long tickStart;
    private StackTree tick = new StackTree();
    private StackTree recording;
    private long number;

    MainThreadWatch(Thread main) {
        this.main = main;
        self = new Thread(this, "Arcten lag watch");
        self.setDaemon(true);
    }

    void start() {
        self.start();
    }

    void stop() {
        stopped = true;
        self.interrupt();
    }

    /** A new tick begins. Returns what was seen in the one before, which is empty unless it was late. */
    synchronized StackTree nextTick() {
        tickStart = System.nanoTime();
        number++;
        StackTree seen = tick;
        if (!seen.isEmpty()) tick = new StackTree();
        return seen;
    }

    /** From now on look at every tick, late or not. */
    synchronized void record() {
        recording = new StackTree();
    }

    /** What was seen since record(). */
    synchronized StackTree recorded() {
        StackTree seen = recording;
        recording = null;
        return seen;
    }

    @Override
    public void run() {
        long looking = 0;
        while (!stopped) {
            long began = System.nanoTime(), started = tickStart;
            long step = started != 0 && began - started > LONG ? LONG_STEP : STEP;
            try {
                Thread.sleep(step / MS);
            } catch (InterruptedException e) {
                return;
            }
            long now = System.nanoTime();
            looking = look(now, now - began, step, looking);
        }
    }

    /**
     * @param slept how long this thread was asleep, and `step` how long it meant to be
     * @param looking how long the last look took, which counts for what is seen now
     * @return how long this look took
     */
    long look(long now, long slept, long step, long looking) {
        long began, turn;
        boolean late, recorded;
        synchronized (this) {
            began = tickStart;
            turn = number;
            recorded = recording != null;
            if (began == 0 || now - began > GIVE_UP) return 0;
            long over = Math.min(slept - step, now - began);
            if (over >= STALL) {
                tick.stall(over);
                if (recorded) recording.stall(over);
            }
            late = now - began >= LATE;
        }
        if (!late && !recorded) return 0;
        StackTraceElement[] stack = main.getStackTrace();
        long took = Math.max(0, System.nanoTime() - now);
        synchronized (this) {
            if (stack.length > 0) {
                // The tick may have ended in the meantime.
                if (late && turn == number) tick.add(stack, step + looking);
                if (recording != null) recording.add(stack, step + looking);
            }
        }
        return took;
    }
}
