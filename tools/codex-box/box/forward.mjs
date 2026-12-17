// codex-box's forwarder, inside the box: 127.0.0.1:3128 to the host's egress
// filter, over the unix socket mounted at /run/egress/egress.sock. It decides
// nothing: the filter on the host does (tools/codex-box/egress-proxy.py), so
// code in the box replacing this process gains nothing.
import net from "node:net";

const SOCKET = "/run/egress/egress.sock";

const server = net.createServer((client) => {
  const upstream = net.connect(SOCKET);
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", close);
  upstream.on("error", close);
  client.on("close", close);
  upstream.on("close", close);
  client.pipe(upstream);
  upstream.pipe(client);
});

server.on("error", (error) => {
  process.stderr.write(`codex-box forwarder: ${error.code ?? error.message}\n`);
  process.exit(1);
});
server.listen(3128, "127.0.0.1");
