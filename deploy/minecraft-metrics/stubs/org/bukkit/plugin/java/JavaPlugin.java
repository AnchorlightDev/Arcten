package org.bukkit.plugin.java;
public abstract class JavaPlugin implements org.bukkit.plugin.Plugin {
    public final org.bukkit.Server getServer() { return null; }
    public void onEnable() {}
    public void onDisable() {}
}
