{ lib, qemuEifEnv }: {
  env = qemuEifEnv // builtins.fromJSON (builtins.readFile ./enclave-profile.json) // {
    ENCLAVE_PREVIOUS_PCR0 = lib.trim (builtins.readFile ../deploy/enclave/lineage);
  };
  overrideAllowlist = [ "BASE_URL" "BOOTSTRAP_DOMAIN" ];
}
