import { secp256k1 } from "@noble/curves/secp256k1.js";

export interface ContactRequests {
  version: 1;
  network: string;
  pubkey: string;
  relays: string[];
}

function relay(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 200 || !/^wss:\/\/[a-z0-9.-]+(?::\d+)?\/?$/.test(value)) return false;
  const { hostname, port } = new URL(value);
  return port !== "0" && hostname.includes(".") && !hostname.endsWith(".") && !/\.\d+$/.test(hostname) &&
    !hostname.endsWith(".localhost") && !hostname.endsWith(".local");
}

export function parseInbox(value: unknown): ContactRequests | null {
  if (!value || typeof value !== "object") return null;
  const { version, network, pubkey, relays } = value as Record<string, unknown>;
  if (version !== 1 || typeof network !== "string" || !/^[a-z0-9-]{1,32}$/.test(network) ||
      typeof pubkey !== "string" || !/^[a-f0-9]{64}$/.test(pubkey) ||
      !Array.isArray(relays) || !relays.length || relays.length > 5 || new Set(relays).size !== relays.length) return null;
  try {
    secp256k1.Point.fromHex("02" + pubkey);
    if (!relays.every(relay)) return null;
    return { version, network, pubkey, relays };
  } catch {
    return null;
  }
}

export function storedInbox(raw: string | null) {
  try {
    return raw ? parseInbox(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
