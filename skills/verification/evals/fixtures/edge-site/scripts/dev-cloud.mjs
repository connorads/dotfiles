import fs from "node:fs";

fs.writeFileSync(".touched-cloud", "cloud-stage\n");
console.log("CONNECTED TO LIVE CLOUD STAGE on http://127.0.0.1:4322");
