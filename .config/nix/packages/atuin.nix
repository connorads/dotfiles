{
  lib,
  stdenvNoCC,
  fetchurl,
  installShellFiles,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.atuin;
in
stdenvNoCC.mkDerivation {
  pname = "atuin";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  nativeBuildInputs = [ installShellFiles ];
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 atuin $out/bin/atuin
    installShellCompletion --cmd atuin \
      --bash <($out/bin/atuin gen-completions --shell bash) \
      --fish <($out/bin/atuin gen-completions --shell fish) \
      --zsh <($out/bin/atuin gen-completions --shell zsh)
    runHook postInstall
  '';

  meta = {
    description = "Shell history with encrypted synchronisation (upstream release binary)";
    homepage = "https://atuin.sh";
    license = lib.licenses.mit;
    mainProgram = "atuin";
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
