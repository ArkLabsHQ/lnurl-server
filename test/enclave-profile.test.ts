import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { check } from "../scripts/enclave-deploy.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const profile = JSON.parse(read("nix/enclave-profile.json")) as Record<string, string>;

describe("the enclave image", () => {
  it("launches node with exactly package.json's start flags", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const startFlags = pkg.scripts.start.split(" ").filter((a) => a.startsWith("--"));
    const argv = /char \*args\[\] = \{([^}]*)\}/.exec(read("nix/launcher.c"))?.[1] ?? "";
    expect([...argv.matchAll(/"([^"]*)"/g)].map((m) => m[1])).toEqual(startFlags);
  });

  it("bakes a profile the server's own config loader accepts", () => {
    expect(() => loadConfig({ ...profile, TOKEN_ENCRYPTION_KEY: "ab".repeat(32) })).not.toThrow();
  });

  it("keeps the profile consistent with the runtime it runs under", () => {
    expect(profile).not.toHaveProperty("PORT");
    expect(Number(profile.SHUTDOWN_TIMEOUT_MS)).toBeLessThan(10_000);
    expect(Number(profile.MAX_SESSIONS_PER_IP)).toBeGreaterThanOrEqual(Number(profile.MAX_SESSIONS));
    expect(new URL(profile.BASE_URL).host).toBe(profile.BOOTSTRAP_DOMAIN);
    expect(profile.BOOTSTRAP_DOMAIN).toBe(profile.ENCLAVE_FQDN);
  });

  it("commits a deploy/enclave/ tree enclave-deploy accepts", () => {
    expect(() => check(root)).not.toThrow();
  });
});
