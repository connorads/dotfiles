import http from "node:http";

export function startFakeAi({ strict = false, rules = [] } = {}) {
  const calls = [];
  const ruleCounts = rules.map(() => 0);

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/_ai/calls") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ calls }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const idx = rules.findIndex((r) => r.path === req.url);
      if (idx >= 0) {
        const count = ruleCounts[idx]++;
        const reply = rules[idx].respond(count);
        calls.push({ path: req.url, matched: true, status: reply.status });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
        return;
      }
      if (strict) {
        calls.push({ path: req.url, matched: false, status: 400 });
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unmatched path ${req.url}` }));
        return;
      }
      calls.push({ path: req.url, matched: false, status: 200 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, text: "default synthetic reply" }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
