# ==============================================================================
# connorads Nix Configuration
# ==============================================================================
#
# Configurations:
#   - darwinConfigurations."Connors-MacBook-Air"  : macOS desktop workstation (nix-darwin + home-manager)
#   - darwinConfigurations."Connors-Mac-mini"     : macOS headless Tailscale-only dev server (nix-darwin + home-manager)
#   - homeConfigurations."connor@penguin"         : Chromebook Linux container (x86_64)
#   - homeConfigurations."connor@dev"             : Remote/cloud dev machine (aarch64; x86_64 variant: connor@dev-x86_64-linux)
#   - homeConfigurations."codespace"              : GitHub Codespaces (minimal)
#
# RPi5 config: github.com/connorads/rpi5 (system) + homeConfigurations."connor@rpi5" (user env)
#
# Rebuild commands:
#   macOS:  darwin-rebuild switch --flake ~/.config/nix  (alias: drs)
#   Linux:  home-manager switch --flake ~/.config/nix    (alias: hms)
#
# ==============================================================================

{
  description = "connorads nix configuration";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

    nix-darwin.url = "github:nix-darwin/nix-darwin";
    nix-darwin.inputs.nixpkgs.follows = "nixpkgs";

    home-manager.url = "github:nix-community/home-manager";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nix-darwin,
      nixpkgs,
      home-manager,
    }:
    let
      mkPkgs =
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
          overlays = [
            (_final: prev: {
              bloodshot = prev.callPackage ./packages/bloodshot.nix { };
              gh-pr-artifact = prev.callPackage ./packages/gh-pr-artifact.nix { };
              redress = prev.callPackage ./packages/redress.nix { };
              footswitch = prev.callPackage ./packages/footswitch.nix { };
              mise = prev.callPackage ./packages/mise.nix { };
              cargo-fframes = prev.callPackage ./packages/cargo-fframes.nix { };
              lumina-sfx = prev.callPackage ./packages/lumina-sfx.nix { };
            })
          ];
        };

      mkPackages = pkgs: import ./modules/packages.nix { inherit pkgs; };

      mkDarwin =
        extraModules:
        let
          pkgs = mkPkgs "aarch64-darwin";
        in
        nix-darwin.lib.darwinSystem {
          specialArgs = {
            inherit self;
            packages = mkPackages pkgs;
          };
          modules = [
            { nixpkgs.pkgs = pkgs; }
            ./modules/darwin-shared.nix
            ./modules/darwin-ui.nix
            home-manager.darwinModules.home-manager
          ]
          ++ extraModules;
        };

      mkHome =
        system: modules:
        let
          pkgs = mkPkgs system;
        in
        home-manager.lib.homeManagerConfiguration {
          inherit pkgs;
          extraSpecialArgs = {
            packages = mkPackages pkgs;
          };
          inherit modules;
        };

      # dev (remote/cloud) box modules — identical on either arch. Historically
      # ARM (cax*), but x86 (cx*) when Hetzner ARM stock is short, so the config
      # must build on both. Bare `connor@dev` tracks the live box; the
      # arch-qualified variants keep either arch first-class (flake check + a
      # concrete `#connor@dev-<system>` target when the hostname's arch differs).
      devModules = [
        ./modules/linux-base.nix
        ./modules/linux-packages.nix
        # The dev box has no GitHub SSH private key (login keys only); it auths to
        # GitHub via gh's PAT over HTTPS. Override the shared ssh default so
        # `gh repo clone` / ghcl clone over HTTPS with the token instead of SSH.
        ({ lib, ... }: { programs.gh.settings.git_protocol = lib.mkForce "https"; })
      ];
    in
    # ==========================================================================
    # Flake Outputs
    # ==========================================================================
    {
      formatter = nixpkgs.lib.genAttrs [ "aarch64-darwin" "x86_64-linux" "aarch64-linux" ] (
        system: nixpkgs.legacyPackages.${system}.nixfmt
      );

      # macOS: darwin-rebuild switch --flake ~/.config/nix (alias: drs)
      # Air = desktop workstation; mini = headless Tailscale-only dev server.
      darwinConfigurations."Connors-MacBook-Air" = mkDarwin [
        ./modules/darwin-desktop.nix
        { homebrew.casks = [ "logitech-camera-settings" ]; }
      ];
      darwinConfigurations."Connors-Mac-mini" = mkDarwin [
        ./modules/darwin-server.nix
        # Daily keepalive to anchor Claude's rolling 5h usage window (mini-only)
        ./modules/claude-keepalive.nix
        # Android SDK CLI for local Flutter Android builds (no Studio: headless)
        { homebrew.casks = [ "android-commandlinetools" ]; }
      ];

      # Linux: home-manager switch --flake ~/.config/nix (alias: hms)
      homeConfigurations."connor@penguin" = mkHome "x86_64-linux" [
        ./modules/linux-base.nix
        ./modules/linux-tailscale.nix
        ./modules/linux-packages.nix
        ./modules/linux-crostini.nix
        (_: {
          services.ssh-agent.enable = true;
          home.sessionVariables.SSH_AUTH_SOCK = "$XDG_RUNTIME_DIR/ssh-agent";
        })
      ];

      # Bare name resolves for install.sh / `hms` (hostname carries no arch);
      # points at the live box's arch. Both arch variants are always buildable.
      homeConfigurations."connor@dev" = mkHome "aarch64-linux" devModules;
      homeConfigurations."connor@dev-aarch64-linux" = mkHome "aarch64-linux" devModules;
      homeConfigurations."connor@dev-x86_64-linux" = mkHome "x86_64-linux" devModules;

      # Alienware 13 R3 user env: home-manager switch --flake ~/.config/nix (alias: hms)
      homeConfigurations."connor@alien" = mkHome "x86_64-linux" devModules;

      # RPi5 user env: home-manager switch --flake ~/.config/nix (alias: hms)
      homeConfigurations."connor@rpi5" = mkHome "aarch64-linux" [
        ./modules/linux-base.nix
        (
          { packages, ... }:
          {
            home.packages = packages.serverPackages;
          }
        )
      ];

      homeConfigurations."codespace" = mkHome "x86_64-linux" [
        ./modules/linux-base.nix
        ./modules/linux-codespaces.nix
        (
          { lib, ... }:
          {
            home.username = lib.mkForce "codespace";
            home.homeDirectory = lib.mkForce "/home/codespace";
          }
        )
      ];

      # Project devShells: nix develop ~/.config/nix#<name>
      devShells = {
        aarch64-darwin.fframes = (mkPkgs "aarch64-darwin").callPackage ./packages/fframes-shell.nix { };
        x86_64-linux.bloodshot = (mkPkgs "x86_64-linux").callPackage ./packages/bloodshot-shell.nix { };
        aarch64-linux.bloodshot = (mkPkgs "aarch64-linux").callPackage ./packages/bloodshot-shell.nix { };
      };

      packages = {
        aarch64-darwin.bloodshot = (mkPkgs "aarch64-darwin").bloodshot;
        x86_64-linux.bloodshot = (mkPkgs "x86_64-linux").bloodshot;
      };

      # Force-evaluate every configuration to catch typos and broken imports
      # without a full rebuild: nix flake check --flake ~/.config/nix
      # Derived from the config sets so adding a host can't silently escape the
      # check: darwinConfigurations contribute their .system, homeConfigurations
      # their .activationPackage, each bucketed under the derivation's platform.
      checks =
        let
          builds =
            (nixpkgs.lib.mapAttrs (_name: cfg: cfg.system) self.darwinConfigurations)
            // (nixpkgs.lib.mapAttrs (_name: cfg: cfg.activationPackage) self.homeConfigurations);
        in
        nixpkgs.lib.foldlAttrs (
          acc: name: drv:
          nixpkgs.lib.recursiveUpdate acc { ${drv.system}.${name} = drv; }
        ) { } builds;

    };
}
