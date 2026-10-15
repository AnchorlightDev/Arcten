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
 *
 * Proxy mode (when velocity.toml is present): behaves like Velocity from the outside — binds from
 * velocity.toml, prints Velocity's "Done" line, takes "end" and "velocity reload", and on start/reload
 * actually connects to every backend in [servers] with a status ping and logs whether it's reachable.
 * It does not forward players.
 */
public class TestServer {
  static final AtomicBoolean saving = new AtomicBoolean(true);
  static volatile boolean stopping = false;
  static Properties props = new Properties();
  static Path world;

  static boolean proxy = false;
  static Map<String, String> backends = new LinkedHashMap<>();
  static String proxyMotd = "A Velocity Server";
  static int proxyMax = 500;

  public static void main(String[] args) throws Exception {
    long t0 = System.currentTimeMillis();
    if (Files.exists(Path.of("velocity.toml"))) { runProxy(t0); return; }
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

  // ── Proxy mode ──────────────────────────────────────────────────────────
  static void readToml() throws IOException {
    backends.clear();
    String section = "";
    for (String raw : Files.readAllLines(Path.of("velocity.toml"))) {
      String line = raw.trim();
      if (line.startsWith("[")) { section = line; continue; }
      int eq = line.indexOf('=');
      if (eq < 0 || line.startsWith("#")) continue;
      String k = line.substring(0, eq).trim(), v = line.substring(eq + 1).trim();
      if (section.equals("") && k.equals("motd")) proxyMotd = v.replaceAll("^\"|\"$", "");
      if (section.equals("") && k.equals("show-max-players")) proxyMax = Integer.parseInt(v);
      if (section.equals("") && k.equals("bind")) props.setProperty("server-port", v.replaceAll(".*:(\\d+)\"?$", "$1"));
      if (section.equals("[servers]") && !k.equals("try")) backends.put(k, v.replaceAll("^\"|\"$", ""));
    }
  }

  static void checkBackends() {
    for (var e : backends.entrySet()) {
      String[] hp = e.getValue().split(":");
      String r = pingBackend(hp[0], Integer.parseInt(hp[1]));
      log("[server connection] " + e.getKey() + " (" + e.getValue() + ") " + r);
    }
  }

  static String pingBackend(String host, int port) {
    try (Socket s = new Socket()) {
      s.connect(new InetSocketAddress(host, port), 2000);
      s.setSoTimeout(2000);
      OutputStream out = s.getOutputStream();
      ByteArrayOutputStream hs = new ByteArrayOutputStream();
      writeVarInt(hs, 769); hs.write(str(host)); hs.write((port >> 8) & 0xff); hs.write(port & 0xff); writeVarInt(hs, 1);
      send(out, 0, hs.toByteArray());
      send(out, 0, new byte[0]);
      DataInputStream in = new DataInputStream(new BufferedInputStream(s.getInputStream()));
      readVarInt(in); readVarInt(in);
      int n = readVarInt(in);
      String json = new String(in.readNBytes(n), StandardCharsets.UTF_8);
      String ver = json.replaceAll(".*\"version\":\\{\"name\":\"([^\"]*)\".*", "$1");
      return "reachable (" + ver + ")";
    } catch (Exception ex) {
      return "UNREACHABLE: " + ex.getClass().getSimpleName() + (ex.getMessage() != null ? " " + ex.getMessage() : "");
    }
  }

  static void runProxy(long t0) throws Exception {
    proxy = true;
    log("Booting up Velocity 3.4.0 (Lodestar test proxy)...");
    readToml();
    if (!Files.exists(Path.of("forwarding.secret"))) { log("ERROR: forwarding.secret is missing"); System.exit(1); }
    int port = Integer.parseInt(props.getProperty("server-port", "25565").trim());
    ServerSocket ss = new ServerSocket();
    ss.setReuseAddress(true);
    ss.bind(new InetSocketAddress(port));
    log("Listening on /0.0.0.0:" + port);
    Thread net = new Thread(() -> { while (!ss.isClosed()) { try { Socket s = ss.accept(); new Thread(() -> handle(s)).start(); } catch (IOException x) { return; } } });
    net.setDaemon(true); net.start();
    checkBackends();
    log(String.format("Done (%.2fs)!", (System.currentTimeMillis() - t0) / 1000.0));
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    String line;
    while ((line = in.readLine()) != null) {
      String c = line.trim();
      if (c.isEmpty()) continue;
      if (c.equals("end") || c.equals("shutdown")) { log("Shutting down the proxy..."); ss.close(); System.exit(0); }
      else if (c.equals("velocity reload")) { readToml(); checkBackends(); log("Configuration successfully reloaded."); }
      else if (c.equals("glist")) log("There are 0 players online.");
      else if (c.equals("velocity version")) log("Velocity 3.4.0 (Lodestar test proxy)");
      else log("Unknown command.");
    }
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
          String motd = (proxy ? proxyMotd : props.getProperty("motd", "A Minecraft Server")).replace("\"", "\\\"");
          String json = "{\"version\":{\"name\":\"" + (proxy ? "Velocity 3.4.0" : "1.21.4") + "\",\"protocol\":769},\"players\":{\"max\":" + (proxy ? String.valueOf(proxyMax) : props.getProperty("max-players", "20").trim())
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
