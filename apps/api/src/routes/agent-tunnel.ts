/**
 * WebSocket tunnel for agents behind restrictive firewalls. The agent connects
 * to wss://<panel>/api/v1/agent/tunnel and authenticates by presenting its
 * client certificate and a signature, replicating mTLS trust at the
 * application layer. After authentication the WebSocket carries the same
 * JSON-encoded messages as the gRPC gateway.
 */
import { createVerify } from "node:crypto";
import forge from "node-forge";
import { WebSocketServer } from "ws";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

export const agentTunnelRoutes: FastifyPluginAsyncZod = async (app) => {
  const { sql, agent: { ca } } = app.deps;
  const wss = new WebSocketServer({ noServer: true });

  app.get("/agent/tunnel", {
    schema: { tags: ["Agent"], summary: "WebSocket tunnel for agent connections", hide: true },
    config: { csrfExempt: true } as never,
  }, async (req, reply) => {
    const gateway = app.deps.gateway;
    if (!gateway) {
      return reply.code(503).send({ error: { code: "gateway_unavailable", message: "Gateway not ready" } });
    }

    const rawReq = req.raw;
    const socket = (rawReq as any).socket;
    if (!rawReq.headers.upgrade || rawReq.headers.upgrade.toLowerCase() !== "websocket") {
      return reply.code(426).send({ error: { code: "upgrade_required", message: "WebSocket upgrade required" } });
    }

    reply.hijack();
    wss.handleUpgrade(rawReq, socket, Buffer.alloc(0), (ws) => {
      const authTimeout = setTimeout(() => {
        ws.close(4001, "Authentication timeout");
      }, 10_000);

      let authenticated = false;
      ws.once("message", async (raw) => {
        clearTimeout(authTimeout);
        try {
          const msg = JSON.parse(typeof raw === "string" ? raw : (raw as Buffer).toString()) as {
            type: string; certPem: string; timestamp: number; signature: string;
          };
          if (msg.type !== "auth" || !msg.certPem || !msg.timestamp || !msg.signature) {
            ws.close(4002, "Invalid auth message");
            return;
          }

          // Timestamp must be within 60 seconds to prevent replay.
          if (Math.abs(Date.now() / 1000 - msg.timestamp) > 60) {
            ws.close(4003, "Auth timestamp expired");
            return;
          }

          // Verify the certificate is signed by our CA.
          let cert: forge.pki.Certificate;
          try {
            cert = forge.pki.certificateFromPem(msg.certPem);
            if (!ca.cert.verify(cert)) {
              ws.close(4004, "Certificate not issued by this CA");
              return;
            }
          } catch {
            ws.close(4004, "Invalid certificate");
            return;
          }

          // Extract serial and check the database (same logic as the gRPC gateway).
          const serial = cert.serialNumber.toLowerCase().replace(/^0+/, "");
          const [row] = await sql<{ node_id: string; revoked: boolean; expired: boolean; removed: boolean }[]>`
            SELECT c.node_id, c.revoked_at IS NOT NULL AS revoked, c.not_after < now() AS expired, n.removed_at IS NOT NULL AS removed
            FROM node_certificates c JOIN nodes n ON n.id = c.node_id
            WHERE ltrim(c.serial, '0') = ${serial}`;
          if (!row || row.revoked || row.expired || row.removed) {
            ws.close(4005, "Credentials revoked or unknown");
            return;
          }

          // Verify signature: the agent signed "arcten-tunnel:<serial>:<timestamp>" with its private key.
          const payload = `arcten-tunnel:${serial}:${msg.timestamp}`;
          const publicKeyPem = forge.pki.publicKeyToPem(cert.publicKey as forge.pki.rsa.PublicKey);
          const verifier = createVerify("RSA-SHA256");
          verifier.update(payload);
          if (!verifier.verify(publicKeyPem, msg.signature, "base64")) {
            ws.close(4006, "Signature verification failed");
            return;
          }

          authenticated = true;
          const peerIp = req.ip;
          await gateway.addTunnelSession(row.node_id, serial, peerIp, ws);
        } catch (err) {
          req.log.error({ err }, "tunnel auth failed");
          if (!authenticated) ws.close(4099, "Internal error");
        }
      });

      ws.on("error", () => {
        clearTimeout(authTimeout);
      });
    });
  });
};
