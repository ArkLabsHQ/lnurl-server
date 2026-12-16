import { fileURLToPath } from "node:url";
import { compose, ROOT } from "../../../regtest/lib/compose.mjs";
import { loadEnv } from "../../../regtest/lib/env.mjs";

loadEnv(ROOT, undefined, { quiet: true });
const overlay = fileURLToPath(new URL("./executor-public.yml", import.meta.url));
process.exitCode = compose(["-f", overlay, "up", "-d", "--no-deps", "executor"]).code;
