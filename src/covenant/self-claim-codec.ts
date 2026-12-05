import { arkade, VHTLCV2ContractHandler, type VHTLC } from "@arkade-os/sdk";
import { MalformedRecordError } from "../errors.js";

export type SelfClaimScript = InstanceType<typeof VHTLC.ScriptV2> | InstanceType<typeof arkade.ArkadeProgramScript>;

export function selfClaimParams(script: SelfClaimScript): { version: 1 | 2; script: Record<string, string> } {
  if (script instanceof arkade.ArkadeProgramScript) {
    return { version: 2, script: arkade.serializeArkadeContractParams({ program: script.program, args: script.args, ...script.keys }) };
  }
  return { version: 1, script: VHTLCV2ContractHandler.serializeParams(script.options) };
}

export function serializeSelfClaim(
  script: SelfClaimScript,
  expectedAmount: number,
): string {
  if (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0) {
    throw new Error("self-claim expectedAmount must be a positive safe integer");
  }
  const { version, script: params } = selfClaimParams(script);
  return JSON.stringify({ version, expectedAmount, params });
}

export function deserializeSelfClaim(encoded: string): ReturnType<typeof restoreSelfClaim> {
  let value: unknown;
  try { value = JSON.parse(encoded); } catch { throw new MalformedRecordError("invalid self-claim recovery JSON"); }
  if (!value || typeof value !== "object") throw new MalformedRecordError("invalid self-claim recovery object");
  const record = value as { version?: unknown; expectedAmount?: unknown; params?: unknown };
  return restoreSelfClaim(record.version, record.expectedAmount, record.params);
}

export function restoreSelfClaim(version: unknown, expectedAmount: unknown, params: unknown): {
  script: SelfClaimScript;
  expectedAmount: number;
} {
  if (version !== 1 && version !== 2) throw new MalformedRecordError("unsupported self-claim recovery version");
  if (typeof expectedAmount !== "number" || !Number.isSafeInteger(expectedAmount) || expectedAmount <= 0) {
    throw new MalformedRecordError("invalid self-claim expectedAmount");
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new MalformedRecordError("invalid self-claim parameters");
  }
  for (const value of Object.values(params)) {
    if (typeof value !== "string") throw new MalformedRecordError("invalid self-claim parameter value");
  }
  const scriptParams = params as Record<string, string>;
  if (version === 2) {
    const { program, args, ...keys } = arkade.deserializeArkadeContractParams(scriptParams);
    return { script: new arkade.ArkadeProgramScript(program, args, keys), expectedAmount };
  }
  return {
    script: VHTLCV2ContractHandler.createScript(scriptParams),
    expectedAmount,
  };
}
