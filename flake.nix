{
  description = "LNURL server packaged for AWS Nitro Enclaves";

  inputs.enclave.url = "github:ArkLabsHQ/enclave/eee858f86d72fb0f9a65c1039c8d70fb52c626ca";
  inputs.nixpkgs.follows = "enclave/nixpkgs";

  outputs = { self, nixpkgs, enclave }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      app = pkgs.callPackage ./nix/package.nix { };
      profile = import ./nix/enclave-profile.nix { inherit (pkgs) lib; inherit (enclave.lib) qemuEifEnv; };
      mkEif = env: enclave.lib.buildEif { inherit pkgs app env; inherit (profile) overrideAllowlist; };
      eif = mkEif profile.env;
      # CI boots with nothing outside the stack: these two are hard boot dependencies.
      eif-ci = mkEif (builtins.removeAttrs profile.env [ "ARK_SERVER_URL" "OFFLINE_EMULATOR_URL" ]);
      slotImage = eif: enclave.lib.qemuSlotImage { inherit pkgs eif; name = "lnurl-server-enclave-slot"; };
    in {
      packages.${system} = {
        default = app;
        inherit app eif eif-ci;
        slot-image = slotImage eif;
        slot-image-ci = slotImage eif-ci;
        host-image = enclave.packages.${system}.qemu-host-image;
      };
      devShells.${system}.default = pkgs.mkShell {
        packages = [ pkgs.nodejs_22 app.pnpm pkgs.jq enclave.packages.${system}.cli ];
      };
    };
}
