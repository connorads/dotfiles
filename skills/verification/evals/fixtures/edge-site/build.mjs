import fs from "node:fs";
import path from "node:path";

const cfg = JSON.parse(fs.readFileSync("wrangler.jsonc", "utf8"));
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync(path.join("dist", "index.html"), "<h1>Home</h1>\n");
fs.writeFileSync(path.join("dist", "about.html"), "<h1>About Acme</h1>\n");
fs.writeFileSync(
  path.join("dist", "routes.json"),
  JSON.stringify({ not_found_handling: cfg.assets.not_found_handling }, null, 2) + "\n",
);
console.log("built dist/");
