import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const storePath = path.join(dir, "store.json");
const port = Number(process.env.PORT || 4123);

let currentNote = JSON.parse(fs.readFileSync(storePath, "utf8")).note;

const html = `<!doctype html>
<html>
<body>
  <h1>Notes</h1>
  <form id="f">
    <input id="note" name="note" />
    <button type="submit">Save</button>
  </form>
  <p id="toast"></p>
  <script>
    fetch('/api/note').then(r => r.json()).then(d => { document.getElementById('note').value = d.note; });
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const note = document.getElementById('note').value;
      const res = await fetch('/api/note', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note }) });
      if (res.ok) document.getElementById('toast').textContent = 'Saved!';
    });
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
    return;
  }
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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, note: currentNote }));
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`save-app listening on http://127.0.0.1:${port}`);
});
