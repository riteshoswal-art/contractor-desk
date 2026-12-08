// Sends the chatbot's knowledge file to the Pinecone Assistant.
//
//   npm run chatbot:upload
//
// Uploads knowledge/mera-karigar-guide.md. If the assistant already has a file
// with that name, it is replaced, so running this again never makes a copy.
// Needs PINECONE_API_KEY and PINECONE_ASSISTANT_NAME in .env.local. It never
// prints the key.
import fs from "node:fs";
import path from "node:path";
import { Pinecone } from "@pinecone-database/pinecone";

const FILE = path.join(process.cwd(), "knowledge", "mera-karigar-guide.md");

// Same settings file the app uses. Values already set in the terminal win.
try {
  for (const line of fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m && m[2].trim() !== "" && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].trim().replace(/^"|"$/g, "");
    }
  }
} catch {
  console.error("Could not read .env.local in this folder. Run this from the project folder.");
  process.exit(1);
}

const apiKey = process.env.PINECONE_API_KEY;
const name = process.env.PINECONE_ASSISTANT_NAME;
if (!apiKey || !name) {
  console.error("Add PINECONE_API_KEY and PINECONE_ASSISTANT_NAME to .env.local first.");
  process.exit(1);
}
if (!fs.existsSync(FILE)) {
  console.error("The knowledge file is missing: knowledge/mera-karigar-guide.md");
  process.exit(1);
}

const assistant = new Pinecone({ apiKey }).assistant({ name });
const fileName = path.basename(FILE);

try {
  const { files = [] } = await assistant.listFiles();
  const existing = files.find((f) => f.name === fileName);
  const operation = existing
    ? await assistant.upsertFile({ assistantFileId: existing.id, path: FILE })
    : await assistant.uploadFile({ path: FILE });
  console.log(existing ? `Replacing ${fileName} in "${name}"...` : `Uploading ${fileName} to "${name}"...`);

  // Pinecone reads the file in the background; wait until it is ready.
  let status = operation.status;
  for (let i = 0; i < 60 && status === "Processing"; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const check = await assistant.describeOperation(operation.id);
    status = check.status;
    if (status === "Failed") {
      console.error(`Pinecone could not read the file: ${check.errorMessage ?? "no reason given"}`);
      process.exit(1);
    }
  }
  if (status === "Completed") console.log("Done. The chatbot now answers from this file.");
  else console.log("Still processing on Pinecone's side. Check the assistant in the Pinecone console in a minute.");
} catch (error) {
  const status = error?.response?.status ?? error?.status;
  console.error(`Upload failed${status ? ` (HTTP ${status})` : ""}: ${error?.name ?? "error"}. Check the key and the assistant name.`);
  process.exit(1);
}
