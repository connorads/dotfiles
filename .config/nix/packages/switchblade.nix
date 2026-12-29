{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:

let
  pin = (builtins.fromJSON (builtins.readFile ./pins.json)).packages.switchblade;
in
stdenvNoCC.mkDerivation {
  pname = "switchblade";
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
    cp -R Switchblade.app "$out/Applications/"
    ln -s "$out/Applications/Switchblade.app/Contents/MacOS/switchblade" "$out/bin/switchblade"
    runHook postInstall
  '';

  meta = {
    description = "Native keyboard launcher";
    homepage = "https://anoma.ly/switchblade/";
    license = lib.licenses.mit;
    mainProgram = "switchblade";
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
