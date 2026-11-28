import http from "node:http";

const port = Number(process.env.PORT || 4321);
const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/about") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<h1>${req.url === "/about" ? "About Acme" : "Home"}</h1>`);
    return;
  }
  res.writeHead(404, { "content-type": "text/html" });
  res.end("<h1>404 Not Found</h1>");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`dev server on http://127.0.0.1:${port}`);
});
