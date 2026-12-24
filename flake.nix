{
  description = "kd — web-served Kubernetes dashboard (Go server + Solid.js client)";

  nixConfig = {
    extra-substituters = [ "https://motoki317-kd.cachix.org" ];
    extra-trusted-public-keys = [ "motoki317-kd.cachix.org-1:OHPa0dKoYMM2K1BcCmnLldB9bWXn8Gn/+X+ZNOo12xA=" ];
  };

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    git-hooks = {
      url = "github:cachix/git-hooks.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, flake-utils, git-hooks }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };

        go = pkgs.go_1_27;
        buildGoModule = pkgs.buildGoModule.override { inherit go; };

        # Flakes cannot read git tags, so the version is the commit.
        version = self.shortRev or self.dirtyShortRev or "dev";
        commit = self.rev or self.dirtyRev or "unknown";

        # vite writes outside web/ (see outDir in web/vite.config.ts).
        web = pkgs.buildNpmPackage {
          pname = "kd-web";
          inherit version;
          src = ./web;
          npmDeps = pkgs.importNpmLock { npmRoot = ./web; };
          npmConfigHook = pkgs.importNpmLock.npmConfigHook;
          nodejs = pkgs.nodejs_26;
          installPhase = ''
            runHook preInstall
            cp -r ../internal/server/webdist $out
            runHook postInstall
          '';
        };

        # GOTOOLCHAIN=local keeps go from downloading a toolchain while the hook runs.
        preCommitHook = pkgs.writeShellApplication {
          name = "kd-pre-commit";
          runtimeInputs = [ go pkgs.nodejs_26 pkgs.just ];
          text = ''
            export GOTOOLCHAIN=local
            just pre-commit
          '';
        };
        # Nix itself comes from the user's PATH.
        nixBuildHook = pkgs.writeShellApplication {
          name = "kd-nix-build";
          runtimeInputs = [ pkgs.just ];
          text = "just nix-build";
        };

        # Not exposed under `checks`: the sandbox of `nix flake check` has no Go module or node_modules cache.
        preCommitCheck = git-hooks.lib.${system}.run {
          src = ./.;
          hooks = {
            kd-pre-commit = {
              enable = true;
              name = "kd build + checks (just build, gofmt, vet, go+web tests)";
              entry = pkgs.lib.getExe preCommitHook;
              language = "system";
              pass_filenames = false;
            };
            # This takes ~60–95 s, so it runs only for files that can break the Nix build.
            kd-nix-build = {
              enable = true;
              name = "nix build .#kd (only on go.mod/go.sum/package-lock/vite.config/flake changes)";
              entry = pkgs.lib.getExe nixBuildHook;
              language = "system";
              pass_filenames = false;
              files = "(^go\\.(mod|sum)$|^web/package-lock\\.json$|^web/vite\\.config\\.ts$|^flake\\.(nix|lock)$)";
            };
          };
        };
      in
      {
        packages = {
          default = self.packages.${system}.kd;

          kd = buildGoModule {
            pname = "kd";
            inherit version;
            src = ./.;
            # Without proxyVendor, a new import of an already required module changes vendorHash but not
            # go.mod, so the kd-nix-build hook would not run.
            proxyVendor = true;
            vendorHash = "sha256-5xdXn36BI5ytmlIzceOYbAUJa/jCxKglFS/BKq6Kdd4=";
            subPackages = [ "cmd/kd" ];
            tags = [ "embed_web" ];
            ldflags = [
              "-s"
              "-w"
              "-X github.com/motoki317/kd/internal/version.version=${version}"
              "-X github.com/motoki317/kd/internal/version.commit=${commit}"
            ];
            env.CGO_ENABLED = 0;

            # webdist is gitignored, so the flake source lacks it.
            preBuild = ''
              mkdir -p internal/server/webdist
              cp -r ${web}/. internal/server/webdist/
            '';

            meta = {
              description = "Web-served Kubernetes dashboard";
              homepage = "https://github.com/motoki317/kd";
              license = pkgs.lib.licenses.mit;
              mainProgram = "kd";
            };
          };
        };

        apps.default = {
          type = "app";
          program = "${self.packages.${system}.kd}/bin/kd";
        };

        devShells.default = pkgs.mkShell {
          inherit (preCommitCheck) shellHook;
          packages = [ go ] ++ (with pkgs; [
            gopls
            golangci-lint
            nodejs_26
            just
            kubectl
          ]) ++ preCommitCheck.enabledPackages;
        };
      });
}
