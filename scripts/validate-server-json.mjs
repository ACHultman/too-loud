#!/usr/bin/env node
// Checks a server.json against the MCP Registry's JSON Schema, so a field the
// registry would reject fails here and not at publish time.
//
//   npm run validate:server-json                 checks ./server.json
//   node scripts/validate-server-json.mjs FILE   checks another one (the release workflow's)
//
// The schema is vendored at schemas/server.schema.json so the check runs
// offline and means the same thing next month. It is the file published at
// the URL in its own "$id"; server.json has to name that same URL in "$schema".
// To move to a newer schema, replace the file and the "$schema" line together.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv } from "ajv";
import addFormats from "ajv-formats";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = resolve(process.argv[2] ?? resolve(root, "server.json"));
const schema = JSON.parse(readFileSync(resolve(root, "schemas", "server.schema.json"), "utf8"));

let document;
try {
  document = JSON.parse(readFileSync(target, "utf8"));
} catch (error) {
  console.error(`${target}: cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

if (document !== undefined) {
  const problems = [];
  if (document.$schema !== schema.$id) {
    problems.push(`$schema is ${JSON.stringify(document.$schema)}, but the vendored schema is ${schema.$id}`);
  }
  // strict: false because the generated schema carries keywords ("example") Ajv does not know.
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats.default(ajv);
  const validate = ajv.compile(schema);
  if (!validate(document)) {
    for (const issue of validate.errors ?? []) {
      problems.push(`${issue.instancePath || "/"} ${issue.message ?? "is invalid"}${issue.params ? ` ${JSON.stringify(issue.params)}` : ""}`);
    }
  }
  if (problems.length > 0) {
    console.error(`${target} is not a valid MCP Registry server.json:`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(`ok: ${target} is valid against ${schema.$id}`);
  }
}
