{
  lib,
  stdenvNoCC,
  fetchurl,
  installShellFiles,
}:

let
  version = "2026.12.15";

  # Upstream's release tarballs, checked against the release's SHASUMS256.txt.
  # Linux takes the static musl build so no glibc from the host is involved.
  sources = {
    aarch64-darwin = {
      suffix = "macos-arm64";
      hash = "sha256-+qv5WYCnOUuXbgWcCfldM8wl6i9/iWlQ49gBA7yFIOQ=";
    };
    x86_64-linux = {
      suffix = "linux-x64-musl";
      hash = "sha256-h511u2zpP0hFyo/x4JI/iTDzjIC2IsVzjUckx66UaFQ=";
    };
    aarch64-linux = {
      suffix = "linux-arm64-musl";
      hash = "sha256-T9aafFFJXsl9JPMBCHwQHejlm2KJ9z2Ejc7Y/Ww8d7I=";
    };
  };

  system = stdenvNoCC.hostPlatform.system;
  source = sources.${system} or (throw "mise: no release binary for ${system}");
in
stdenvNoCC.mkDerivation {
  pname = "mise";
  inherit version;

  src = fetchurl {
    url = "https://github.com/jdx/mise/releases/download/v${version}/mise-v${version}-${source.suffix}.tar.gz";
    inherit (source) hash;
  };

  sourceRoot = "mise";

  nativeBuildInputs = [ installShellFiles ];

  # The tarball ships no completions; the binary generates self-contained ones.
  installPhase = ''
    runHook preInstall
    install -Dm755 bin/mise $out/bin/mise
    # mise's packaging hook: a store install cannot self-update in place.
    install -Dm644 /dev/null $out/lib/mise/.disable-self-update
    installManPage man/man1/mise.1
    export HOME=$TMPDIR
    installShellCompletion --cmd mise \
      --bash <($out/bin/mise completion bash) \
      --fish <($out/bin/mise completion fish) \
      --zsh <($out/bin/mise completion zsh)
    runHook postInstall
  '';

  meta = {
    description = "Dev tools, env vars and task runner (upstream release binary)";
    homepage = "https://mise.jdx.dev";
    license = lib.licenses.mit;
    mainProgram = "mise";
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
