{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (
        pkgs:
        let
          frontend = pkgs.stdenv.mkDerivation (finalAttrs: {
            pname = "publictransit-frontend";
            version = "0.0.1";
            src = ./frontend;

            pnpmDeps = pkgs.fetchPnpmDeps {
              inherit (finalAttrs) pname version src;
              fetcherVersion = 5;
              hash = "sha256-eUAcXHp63HhHJ4CJ9q4KCcB9zXyaVNx8wAWpAT621FI=";
            };

            nativeBuildInputs = [
              pkgs.nodejs_24
              pkgs.pnpm
              pkgs.pnpmConfigHook
            ];

            buildPhase = ''
              runHook preBuild
              pnpm build
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              cp -r dist $out
              runHook postInstall
            '';
          });

          backend = pkgs.rustPlatform.buildRustPackage {
            pname = "publictransit-backend";
            version = "0.0.1";
            src = ./backend;
            cargoLock.lockFile = ./backend/Cargo.lock;
            preCheck = ''
              export SSL_CERT_FILE="${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
            '';
          };
        in
        {
          inherit frontend backend;

          default = pkgs.runCommand "publictransit" { nativeBuildInputs = [ pkgs.makeWrapper ]; } ''
            mkdir -p $out/bin
            makeWrapper ${backend}/bin/backend $out/bin/publictransit \
              --set FRONTEND_DIR ${frontend}
          '';
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.cargo
            pkgs.rustc
            pkgs.clippy
            pkgs.rustfmt
            pkgs.rust-analyzer

            pkgs.nodejs_24
            pkgs.pnpm
            pkgs.gnumake
            pkgs.curl

            pkgs.mosquitto
            pkgs.caddy
            pkgs.openssl
            pkgs.otel-tui
          ];
        };
      });

      nixosModules.default =
        { pkgs, ... }@args:
        import ./module.nix { package = self.packages.${pkgs.stdenv.hostPlatform.system}.default; } args;
    };
}
