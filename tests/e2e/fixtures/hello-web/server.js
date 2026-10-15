// Fixture web app used by Lodestar's deployment tests.
const http = require("node:http");
const port = Number(process.env.PORT || 3000);
const greeting = process.env.GREETING || "Hello";
const version = process.env.APP_VERSION || "dev";
if (process.env.CRASH_ON_START === "1") {
  console.error("Refusing to start: CRASH_ON_START=1");
  process.exit(1);
}
http
  .createServer((req, res) => {
    if (req.url === "/healthz") return res.writeHead(200).end("ok");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`${greeting} from hello-web ${version} (${process.env.HOSTNAME})\n`);
  })
  .listen(port, () => console.log(`hello-web ${version} listening on ${port}`));
// Exit promptly on docker stop (PID 1 gets no default SIGTERM handler).
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
