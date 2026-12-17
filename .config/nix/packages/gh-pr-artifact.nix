{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  pins = (builtins.fromJSON (builtins.readFile ./pins.json)).packages;
  pin =
    pins."gh-pr-artifact-${stdenvNoCC.hostPlatform.system}"
      or (throw "gh-pr-artifact: unsupported system ${stdenvNoCC.hostPlatform.system}");
in
stdenvNoCC.mkDerivation {
  pname = "gh-pr-artifact";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 "$src" "$out/bin/gh-pr-artifact"
    runHook postInstall
  '';

  meta = {
    description = "GitHub CLI extension for pull request artifacts";
    homepage = "https://github.com/github/gh-pr-artifact";
    license = lib.licenses.mit;
    mainProgram = "gh-pr-artifact";
    platforms = [
      "aarch64-darwin"
      "aarch64-linux"
      "x86_64-linux"
    ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
