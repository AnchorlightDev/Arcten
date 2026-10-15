import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Lodestar test fixture standing in for a Paper server where Paper can't be downloaded (CI sandboxes).
 * It is NOT a Minecraft server: it implements only what Lodestar manages from the outside —
 * EULA gate, server.properties, a world folder, Paper-style console lines and commands, graceful stop,
 * and the real Server List Ping protocol (handshake/status/ping) on server-port.
 */
public class TestServer {
  static final AtomicBoolean saving = new AtomicBoolean(true);
  static volatile boolean stopping = false;
  static Properties props = new Properties();
  static Path world;

  public static void main(String[] args) throws Exception {
    long t0 = System.currentTimeMillis();
    log("Starting minecraft server version 1.21.4 (Lodestar test server)");
    Path eula = Path.of("eula.txt");
    Properties e = new Properties();
    if (Files.exists(eula)) try (var r = Files.newBufferedReader(eula)) { e.load(r); }
    if (!"true".equalsIgnoreCase(e.getProperty("eula", "false").trim())) {
      Files.writeString(eula, "eula=false\n");
      log("You need to agree to the EULA in order to run the server. Go to eula.txt for more info.");
      System.exit(1);
    }
    Path sp = Path.of("server.properties");
    if (Files.exists(sp)) try (var r = Files.newBufferedReader(sp)) { props.load(r); }
    int port = Integer.parseInt(props.getProperty("server-port", "25565").trim());
    world = Path.of(props.getProperty("level-name", "world").trim());
    Files.createDirectories(world.resolve("region"));
    Path level = world.resolve("level.dat");
    if (!Files.exists(level)) {
      log("Preparing level \"" + world + "\"");
      byte[] b = new byte[4096]; new Random().nextBytes(b);
      Files.write(level, b);
      Files.write(world.resolve("region/r.0.0.mca"), b);
    }
    log("Using " + Runtime.getRuntime().availableProcessors() + " threads, max memory " + (Runtime.getRuntime().maxMemory() >> 20) + " MiB");
    ServerSocket ss = new ServerSocket();
    ss.setReuseAddress(true);
    ss.bind(new InetSocketAddress(port));
    log("Starting Minecraft server on *:" + port);
    Thread net = new Thread(() -> { while (!ss.isClosed()) { try { Socket s = ss.accept(); new Thread(() -> handle(s)).start(); } catch (IOException x) { return; } } });
    net.setDaemon(true); net.start();
    Runtime.getRuntime().addShutdownHook(new Thread(() -> { if (!stopping) shutdown(ss, false); }));
    log(String.format("Done (%.3fs)! For help, type \"help\"", (System.currentTimeMillis() - t0) / 1000.0));
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    String line;
    while ((line = in.readLine()) != null) {
      String c = line.trim(); if (c.startsWith("/")) c = c.substring(1);
      if (c.isEmpty()) continue;
      String cmd = c.split(" ")[0].toLowerCase();
      switch (cmd) {
        case "help" -> log("Commands: list, say, save-all, save-off, save-on, stop, version");
        case "list" -> log("There are 0 of a max of " + props.getProperty("max-players", "20").trim() + " players online: ");
        case "say" -> log("[Server] " + c.substring(Math.min(c.length(), 4)).trim());
        case "version" -> log("This server is running Lodestar test server (MC: 1.21.4)");
        case "save-all" -> { touchWorld(); log("Saved the game"); }
        case "save-off" -> { saving.set(false); log("Automatic saving is now disabled"); }
        case "save-on" -> { saving.set(true); log("Automatic saving is now enabled"); }
        case "stop" -> { shutdown(ss, true); System.exit(0); }
        default -> log("Unknown or incomplete command, see below for error");
      }
    }
    // stdin closed: keep running like a real server under a detached console.
    Thread.currentThread().join();
  }

  static synchronized void shutdown(ServerSocket ss, boolean fromCommand) {
    if (stopping) return;
    stopping = true;
    log("Stopping the server");
    log("Saving worlds");
    touchWorld();
    try { ss.close(); } catch (IOException ignored) {}
    log("Saving chunks for level 'ServerLevel[" + world + "]'/minecraft:overworld");
    log("ThreadedAnvilChunkStorage: All dimensions are saved");
  }

  static void touchWorld() {
    try { Files.writeString(world.resolve("session.lock"), "☃"); } catch (IOException ignored) {}
  }

  static void log(String m) {
    var t = java.time.LocalTime.now().withNano(0);
    System.out.println("[" + t + " INFO]: " + m);
    System.out.flush();
  }

  // ── Server List Ping (protocol 769 = 1.21.4) ─────────────────────────────
  static void handle(Socket s) {
    try (s) {
      s.setSoTimeout(5000);
      DataInputStream in = new DataInputStream(new BufferedInputStream(s.getInputStream()));
      OutputStream out = s.getOutputStream();
      readVarInt(in); // length
      int id = readVarInt(in);
      if (id != 0) return;
      readVarInt(in); // protocol
      int n = readVarInt(in); in.readNBytes(n); // host
      in.readUnsignedShort();
      int next = readVarInt(in);
      if (next != 1) {
        // Login: politely refuse (this fixture cannot play).
        String reason = "{\"text\":\"Lodestar test server: joining is not supported\"}";
        send(out, 0, str(reason));
        return;
      }
      while (true) {
        readVarInt(in);
        int pid = readVarInt(in);
        if (pid == 0) {
          String motd = props.getProperty("motd", "A Minecraft Server").replace("\"", "\\\"");
          String json = "{\"version\":{\"name\":\"1.21.4\",\"protocol\":769},\"players\":{\"max\":" + props.getProperty("max-players", "20").trim()
              + ",\"online\":0,\"sample\":[]},\"description\":{\"text\":\"" + motd + "\"},\"enforcesSecureChat\":false}";
          send(out, 0, str(json));
        } else if (pid == 1) {
          byte[] p = in.readNBytes(8);
          send(out, 1, p);
          return;
        } else return;
      }
    } catch (IOException ignored) {}
  }

  static byte[] str(String v) throws IOException {
    byte[] b = v.getBytes(StandardCharsets.UTF_8);
    ByteArrayOutputStream o = new ByteArrayOutputStream(); writeVarInt(o, b.length); o.write(b); return o.toByteArray();
  }
  static void send(OutputStream out, int id, byte[] payload) throws IOException {
    ByteArrayOutputStream body = new ByteArrayOutputStream(); writeVarInt(body, id); body.write(payload);
    ByteArrayOutputStream pkt = new ByteArrayOutputStream(); writeVarInt(pkt, body.size()); body.writeTo(pkt);
    out.write(pkt.toByteArray()); out.flush();
  }
  static int readVarInt(DataInputStream in) throws IOException {
    int v = 0, i = 0; byte b;
    do { b = in.readByte(); v |= (b & 0x7F) << (7 * i++); if (i > 5) throw new IOException("varint"); } while ((b & 0x80) != 0);
    return v;
  }
  static void writeVarInt(OutputStream o, int v) throws IOException {
    while ((v & ~0x7F) != 0) { o.write((v & 0x7F) | 0x80); v >>>= 7; } o.write(v);
  }
}
