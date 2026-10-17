import { javaFor } from "./minecraft-software.js";

export type MinecraftFailureFinding = {
  code: string;
  title: string;
  confidence: "high" | "medium";
  explanation: string;
  actions: string[];
  evidence: string[];
};

/**
 * Match a small set of well-known startup/runtime failure signatures. This is
 * deliberately advisory: raw console text is never returned or copied into an
 * alert, and an unmatched log is reported as inconclusive instead of guessed.
 */
export function diagnoseMinecraftFailure(input: {
  lines: string[];
  lastError: string | null;
  software: string;
  version: string;
  configuredJavaVersion: number | null;
}): MinecraftFailureFinding[] {
  const lines = [...input.lines, input.lastError ?? ""].slice(-2500);
  const log = lines.join("\n");
  const findings: MinecraftFailureFinding[] = [];
  const add = (finding: MinecraftFailureFinding) => findings.push(finding);

  if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded|Cannot allocate memory|oom-kill|oom_kill/i.test(log)) {
    add({
      code: "memory_exhaustion", title: "Possible memory exhaustion", confidence: "high",
      explanation: "The recent server output contains a JVM or operating-system memory exhaustion signature. This may be the cause of the stop, but check node memory pressure and the complete logs before changing limits.",
      actions: ["Review node memory pressure and the server's configured memory limit.", "Check recent world, plugin, or mod changes before increasing the limit."],
      evidence: ["jvm_memory_exhaustion_signature"],
    });
  }

  if (/UnsupportedClassVersionError|class file version .* is newer|has been compiled by a more recent version of the Java Runtime|requires Java\s*(?:version\s*)?\d+/i.test(log)) {
    add({
      code: "java_runtime_mismatch", title: "Possible Java runtime mismatch", confidence: "high",
      explanation: "The server output indicates that a class requires a different Java runtime. Arcten selects a default Java version from the Minecraft release; custom jars or mods may have different requirements.",
      actions: ["Check the server software and every installed plugin or mod's Java requirements.", "For a custom jar, select or provide a runtime compatible with the class version."],
      evidence: ["java_class_version_error"],
    });
  } else if (input.configuredJavaVersion != null && input.configuredJavaVersion !== javaFor(input.version)) {
    add({
      code: "java_runtime_review", title: "Configured Java version differs from the platform default", confidence: "medium",
      explanation: `This server is configured for Java ${input.configuredJavaVersion}; Arcten's default for Minecraft ${input.version} is Java ${javaFor(input.version)}. A custom server jar may intentionally require a different version.`,
      actions: ["Verify the requirements published by the server software and installed plugins or mods before changing Java."],
      evidence: ["configured_java_differs_from_release_default"],
    });
  }

  if (/ModResolutionException|Incompatible mod set|Missing or unsupported mandatory dependencies|requires (?:minecraft|forge|neoforge|fabric) version|NoSuchMethodError|NoClassDefFoundError/i.test(log)) {
    add({
      code: "plugin_or_mod_incompatibility", title: "Possible plugin, mod, or dependency incompatibility", confidence: /ModResolutionException|Missing or unsupported mandatory dependencies|Incompatible mod set/i.test(log) ? "high" : "medium",
      explanation: "The recent output contains a missing-class, dependency, or compatibility signature. It does not identify every conflicting file, so review the first exception and the versions changed most recently.",
      actions: ["Check that each plugin or mod supports this Minecraft version and loader.", "Temporarily remove or roll back the most recently added component, then start the server again."],
      evidence: ["dependency_or_class_loading_signature"],
    });
  }

  if (/Address already in use|Failed to bind to port|Port .* is already in use|Unable to bind.*server socket/i.test(log)) {
    add({
      code: "port_bind_failure", title: "The server could not bind its game port", confidence: "high",
      explanation: "The server output reports a port bind failure. The host port may be occupied, or the server's configured port may not match Arcten's allocation.",
      actions: ["Check this node's port allocations for a conflict.", "Confirm server.properties uses the port managed by Arcten and inspect the node firewall."],
      evidence: ["socket_bind_error"],
    });
  }

  if (/InvalidConfigurationException|could not load (?:the )?config(?:uration)?|mapping values are not allowed here|while parsing a block mapping|expected <block end>|YAMLException/i.test(log)) {
    add({
      code: "invalid_configuration", title: "Possible invalid server or plugin configuration", confidence: "medium",
      explanation: "The output contains a configuration parser or load error. Arcten cannot determine which setting is wrong from this signature alone.",
      actions: ["Review the named configuration file and the last edit made before the failure.", "Restore a known-good configuration or backup, then retry."],
      evidence: ["configuration_parse_or_load_error"],
    });
  }

  if (/Failed to read chunk|RegionFile|Corrupt(?:ed)?(?: NBT| chunk| region)?|Unable to read level data|Exception loading level/i.test(log)) {
    add({
      code: "world_data_read_error", title: "Possible world or region data read error", confidence: "medium",
      explanation: "The output contains a world or region read error. This may indicate a damaged file, an incompatible world change, or a transient storage problem.",
      actions: ["Preserve the current world directory before attempting repairs.", "Check node disk health and compare the affected world files with a verified backup."],
      evidence: ["world_region_read_error"],
    });
  }

  if (findings.length === 0) {
    findings.push({
      code: "insufficient_evidence", title: "No known crash signature found", confidence: "medium",
      explanation: "The retained console output does not match a diagnostic pattern Arcten recognizes. This is not evidence that the server files or configuration are healthy.",
      actions: ["Open the console and review the lines immediately before the process stopped.", "Compare the last successful start with recent software, mod, plugin, and configuration changes."],
      evidence: [],
    });
  }

  return findings.slice(0, 6);
}
