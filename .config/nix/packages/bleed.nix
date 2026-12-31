{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.bleed;
in
stdenvNoCC.mkDerivation {
  pname = "bleed";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  sourceRoot = ".";

  nativeBuildInputs = [ unzip ];

  dontPatch = true;
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/Applications" "$out/bin"
    cp -R Bleed.app "$out/Applications/"
    ln -s "$out/Applications/Bleed.app/Contents/Helpers/bleed" "$out/bin/bleed"
    runHook postInstall
  '';

  meta = {
    description = "Design tool for people and agents";
    homepage = "https://bleed.build/";
    license = lib.licenses.mit;
    mainProgram = "bleed";
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
