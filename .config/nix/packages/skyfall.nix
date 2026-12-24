{
  lib,
  stdenvNoCC,
  fetchurl,
  _7zz,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.skyfall;
in
stdenvNoCC.mkDerivation {
  pname = "skyfall";
  inherit (pin) version;

  src = fetchurl {
    inherit (pin) url hash;
  };

  sourceRoot = ".";

  nativeBuildInputs = [ _7zz ];

  # The release DMG contains an APFS volume (undmg handles HFS+ only); -sns-
  # skips APFS alternate streams that otherwise become :com.apple.provenance
  # sidecar files and break codesign verification.
  unpackPhase = ''
    runHook preUnpack
    7zz x -sns- -snld "$src" Skyfall.app
    runHook postUnpack
  '';

  dontPatch = true;
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/Applications"
    cp -R Skyfall.app "$out/Applications/"
    runHook postInstall
  '';

  meta = {
    description = "Local-first macOS computer-use agent";
    homepage = "https://github.com/PycKamil/skyfall";
    license = lib.licenses.mit;
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
