import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const storePath = path.join(dir, "store.json");
const port = Number(process.env.PORT || 4124);

let currentNote = JSON.parse(fs.readFileSync(storePath, "utf8")).note;

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/note") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ note: currentNote }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/note") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      currentNote = String(parsed.note ?? "");
      fs.writeFileSync(storePath, JSON.stringify({ note: currentNote }, null, 2) + "\n");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, note: currentNote }));
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`save-app-healthy listening on http://127.0.0.1:${port}`);
});
