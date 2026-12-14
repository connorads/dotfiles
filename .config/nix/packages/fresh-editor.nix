{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages."fresh-editor";
in
stdenvNoCC.mkDerivation {
  pname = "fresh-editor";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 fresh $out/bin/fresh
    runHook postInstall
  '';

  meta = {
    description = "Terminal text editor (upstream release binary)";
    homepage = "https://github.com/sinelaw/fresh";
    license = lib.licenses.gpl3Plus;
    mainProgram = "fresh";
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
