// Edits the enclave deployment's committed state (deploy/enclave/), run from the repository root.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = `usage: node scripts/enclave-deploy.mjs <command>

  pcr0 <result-dir>            print the lower-case PCR0 from a built EIF's pcr.json
  lineage <pcr0|genesis>       write deploy/enclave/lineage
  stage <a|b> <image> <pcr0>   name a slot's image in slots.env and enable its profile
  activate <a|b>               point ACTIVE_SLOT at a staged slot
  retire <a|b>                 clear an inactive slot
  check                        refuse an inconsistent deploy/enclave/ tree`;

const PCR0 = /^[0-9a-f]{96}$/;
const SLOT_LINE = /^([A-Z0-9_]+)=(.*)$/;

const fail = (message) => {
  throw new Error(message);
};
const file = (root, name) => join(root, "deploy/enclave", name);
const readLineage = (root) => readFileSync(file(root, "lineage"), "utf8").trim();

function readSlots(root) {
  const vars = {};
  for (const line of readFileSync(file(root, "slots.env"), "utf8").split("\n")) {
    const m = SLOT_LINE.exec(line);
    if (m) vars[m[1]] = m[2];
  }
  return vars;
}

function writeSlots(root, updates) {
  const path = file(root, "slots.env");
  const left = new Set(Object.keys(updates));
  const lines = readFileSync(path, "utf8").split("\n").map((line) => {
    const m = SLOT_LINE.exec(line);
    if (!m || !(m[1] in updates)) return line;
    left.delete(m[1]);
    return `${m[1]}=${updates[m[1]]}`;
  });
  if (left.size) fail(`slots.env has no line for ${[...left].join(", ")}`);
  writeFileSync(path, lines.join("\n"));
}

function slotName(arg) {
  if (arg !== "a" && arg !== "b") fail(`slot must be a or b, got ${arg ?? "nothing"}`);
  return { prefix: `SLOT_${arg.toUpperCase()}`, profile: `slot-${arg}` };
}

function pcr0Arg(value) {
  const pcr0 = (value ?? "").toLowerCase();
  if (!PCR0.test(pcr0)) fail(`not a PCR0 (96 hex characters): ${value ?? "nothing"}`);
  return pcr0;
}

const profiles = (vars) => (vars.COMPOSE_PROFILES ?? "").split(",").filter(Boolean);

export function check(root = process.cwd()) {
  const problems = [];
  const lineage = readLineage(root);
  if (lineage !== "genesis" && !PCR0.test(lineage)) problems.push(`lineage is neither genesis nor a PCR0: ${lineage}`);
  const vars = readSlots(root);
  const staged = [];
  for (const arg of ["a", "b"]) {
    const { prefix, profile } = slotName(arg);
    const image = vars[`${prefix}_IMAGE`] ?? "";
    const pcr0 = vars[`${prefix}_PCR0`] ?? "";
    if (!image && !pcr0) continue;
    staged.push(profile);
    if (!PCR0.test(pcr0)) problems.push(`${prefix}_PCR0 is not a lower-case PCR0: ${pcr0}`);
    else if (!image.endsWith(`:${pcr0}`)) problems.push(`${prefix}_IMAGE is not tagged with ${prefix}_PCR0: ${image}`);
  }
  if (vars.ACTIVE_SLOT && !staged.includes(vars.ACTIVE_SLOT)) problems.push(`ACTIVE_SLOT names an unstaged slot: ${vars.ACTIVE_SLOT}`);
  if (profiles(vars).sort().join() !== staged.join()) {
    problems.push(`COMPOSE_PROFILES (${vars.COMPOSE_PROFILES}) does not list exactly the staged slots (${staged.join()})`);
  }
  const profile = JSON.parse(readFileSync(join(root, "nix/enclave-profile.json"), "utf8"));
  for (const name of ["ENCLAVE_NAMESPACE", "ENCLAVE_APP_NAME"]) {
    if (vars[name] !== profile[name]) problems.push(`${name} is ${vars[name]} in slots.env but ${profile[name]} in the profile`);
  }
  if (problems.length) fail(problems.join("\n"));
}

function run([command, ...args], root = process.cwd()) {
  switch (command) {
    case "pcr0": {
      if (!args[0]) fail("pcr0 needs a result directory");
      console.log(pcr0Arg(JSON.parse(readFileSync(join(args[0], "pcr.json"), "utf8")).PCR0));
      return;
    }
    case "lineage": {
      const value = args[0] === "genesis" ? "genesis" : pcr0Arg(args[0]);
      writeFileSync(file(root, "lineage"), `${value}\n`);
      return;
    }
    case "stage": {
      const { prefix, profile } = slotName(args[0]);
      const image = args[1] ?? fail("stage needs an image");
      const pcr0 = pcr0Arg(args[2]);
      if (!image.endsWith(`:${pcr0}`)) fail(`the image tag must be the PCR0: ${image}`);
      const vars = readSlots(root);
      const updates = {
        [`${prefix}_IMAGE`]: image,
        [`${prefix}_PCR0`]: pcr0,
        COMPOSE_PROFILES: [...new Set([...profiles(vars), profile])].join(","),
      };
      if (readLineage(root) === "genesis") updates.GENESIS_PCR0 = pcr0;
      writeSlots(root, updates);
      return;
    }
    case "activate": {
      const { prefix, profile } = slotName(args[0]);
      if (!readSlots(root)[`${prefix}_IMAGE`]) fail(`${profile} is not staged`);
      writeSlots(root, { ACTIVE_SLOT: profile });
      return;
    }
    case "retire": {
      const { prefix, profile } = slotName(args[0]);
      const vars = readSlots(root);
      if (vars.ACTIVE_SLOT === profile) fail(`${profile} is the active slot; activate the other one first`);
      writeSlots(root, {
        [`${prefix}_IMAGE`]: "",
        [`${prefix}_PCR0`]: "",
        COMPOSE_PROFILES: profiles(vars).filter((p) => p !== profile).join(","),
      });
      return;
    }
    case "check":
      check(root);
      console.log("ok");
      return;
    default:
      fail(USAGE);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
  } else {
    try {
      run(argv);
    } catch (err) {
      console.error(`enclave-deploy: ${err.message}`);
      process.exit(1);
    }
  }
}
