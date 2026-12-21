{
  lib,
  stdenvNoCC,
  fetchurl,
  undmg,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.pi-roam;
in
stdenvNoCC.mkDerivation {
  pname = "pi-roam";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  sourceRoot = ".";

  nativeBuildInputs = [ undmg ];

  dontPatch = true;
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/Applications"
    cp -R "Pi Roam.app" "$out/Applications/"
    runHook postInstall
  '';

  meta = {
    description = "Shared agentic software workspace from Pi";
    homepage = "https://pi.dev/roam";
    license = lib.licenses.mit;
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
