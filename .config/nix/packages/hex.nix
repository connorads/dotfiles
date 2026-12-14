{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.hex;
in
stdenvNoCC.mkDerivation {
  pname = "hex";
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
    cp -R Hex.app "$out/Applications/"
    ln -s "$out/Applications/Hex.app/Contents/MacOS/hex" "$out/bin/hex"
    runHook postInstall
  '';

  meta = {
    description = "Local voice dictation";
    homepage = "https://anoma.ly/hex/";
    license = lib.licenses.mit;
    mainProgram = "hex";
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
