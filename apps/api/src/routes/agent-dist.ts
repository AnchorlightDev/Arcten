import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ApiError } from "../http.js";

const DIST = process.env.ARCTEN_AGENT_DIST_DIR ?? fileURLToPath(new URL("../../../agent/dist", import.meta.url));
const INSTALLER = process.env.ARCTEN_AGENT_INSTALLER ?? fileURLToPath(new URL("../../../../deploy/linux/install-agent.sh", import.meta.url));

const FILES: Record<string, { file: string; type: string }> = {
  "arcten-agent.mjs": { file: path.join(DIST, "arcten-agent.mjs"), type: "text/javascript; charset=utf-8" },
  "agent.proto": { file: path.join(DIST, "agent.proto"), type: "text/plain; charset=utf-8" },
  "arcten-agent-launcher.sh": { file: process.env.ARCTEN_AGENT_LAUNCHER_PATH ?? path.join(path.dirname(INSTALLER), "arcten-agent-launcher.sh"), type: "text/x-shellscript; charset=utf-8" },
  "arcten-volume-quota-helper.mjs": { file: path.join(path.dirname(INSTALLER), "arcten-volume-quota-helper.mjs"), type: "text/javascript; charset=utf-8" },
};

/** Public downloads used by the node installer. Contain no secrets. */
export const agentDistRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get("/agent/install.sh", { schema: { tags: ["Agent"], summary: "Linux agent installer script", security: [] } }, async (_req, reply) => {
    const body = await readFile(INSTALLER).catch(() => null);
    if (!body) throw new ApiError(503, "installer_missing", "The agent installer isn't available on this control plane.");
    return reply.header("content-type", "text/x-shellscript; charset=utf-8").send(body);
  });

  app.get(
    "/agent/download/:file",
    {
      schema: {
        tags: ["Agent"], summary: "Agent bundle files (checksum in x-arcten-sha256)", security: [],
        params: z.object({ file: z.enum(Object.keys(FILES) as [string, ...string[]]) }),
      },
    },
    async (req, reply) => {
      const f = FILES[req.params.file]!;
      const body = await readFile(f.file).catch(() => null);
      if (!body) throw new ApiError(503, "agent_not_built", "The agent bundle hasn't been built on this control plane (pnpm --filter @arcten/agent build).");
      return reply
        .header("content-type", f.type)
        .header("x-arcten-sha256", createHash("sha256").update(body).digest("hex"))
        .send(body);
    },
  );
};
