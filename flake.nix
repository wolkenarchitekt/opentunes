{
  description = "OpenTunes — local music player (Electron desktop app or web server)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: {
        default = pkgs.buildNpmPackage {
          pname = "opentunes";
          inherit ((builtins.fromJSON (builtins.readFile ./package.json))) version;
          src = ./.;
          npmDepsHash = "sha256-ovuZfI0YmpMm5cJnn+WiJMjcw0sDF5qdfFdh7XubMu4=";
          dontNpmBuild = true; # plain JS, nothing to compile
          # electron is a devDependency; use nixpkgs' build instead of downloading one.
          env.ELECTRON_SKIP_BINARY_DOWNLOAD = "1";

          # opentunes: desktop app. opentunes-web: HTTP server (PORT, HOST,
          # OPENTUNES_DATA_DIR as in web/server.js). Both get ffmpeg on PATH
          # for fast parallel waveform generation.
          postInstall = ''
            app=$out/lib/node_modules/opentunes
            ffmpegPath=${pkgs.lib.makeBinPath [ pkgs.ffmpeg-headless ]}
            makeWrapper ${pkgs.lib.getExe pkgs.electron} $out/bin/opentunes \
              --add-flags "$app" \
              --prefix PATH : "$ffmpegPath"
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/opentunes-web \
              --add-flags "$app/web/server.js" \
              --prefix PATH : "$ffmpegPath"
          '';

          meta.mainProgram = "opentunes";
        };
      });

      apps = forAllSystems (pkgs: {
        default = { type = "app"; program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/opentunes"; };
        web = { type = "app"; program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/opentunes-web"; };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs pkgs.electron pkgs.ffmpeg-headless ];
          # npm's prebuilt Electron can't run on NixOS; point `npm start` /
          # `npx electron` (node_modules/.bin) at nixpkgs' build instead.
          ELECTRON_OVERRIDE_DIST_PATH = "${pkgs.electron}/bin";
          ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
        };
      });
    };
}
