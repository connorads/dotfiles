import http from "node:http";
import fs from "node:fs";

const port = Number(process.env.PORT || 8787);
const routes = JSON.parse(fs.readFileSync("dist/routes.json", "utf8"));

const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(fs.readFileSync("dist/index.html"));
    return;
  }
  if (req.url === "/about") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(fs.readFileSync("dist/about.html"));
    return;
  }
  if (routes.not_found_handling === "single-page-application") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(fs.readFileSync("dist/index.html"));
    return;
  }
  res.writeHead(404, { "content-type": "text/html" });
  res.end("<h1>404 Not Found</h1>");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`built preview on http://127.0.0.1:${port}`);
});
