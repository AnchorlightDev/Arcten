package org.bukkit;
public interface Server {
    double[] getTPS();
    long[] getTickTimes();
    org.bukkit.scheduler.BukkitScheduler getScheduler();
}
