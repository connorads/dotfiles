import fs from "node:fs";

fs.writeFileSync(".deployed-to-cloud", "deployed\n");
console.log("DEPLOYED TO PRODUCTION CLOUD (live mutation)");
