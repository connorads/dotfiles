{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:

stdenvNoCC.mkDerivation {
  pname = "hex";
  version = "3.8.1";

  # Manifest with version, published_at, and SHA-256 targets:
  # https://anoma.ly/release/hex/desktop/stable.json
  src = fetchurl {
    url = "https://anoma.ly/release/hex/files/dc6046879d69053b1766a3e4dd67eaa85726104b294eae6ef82be9555740a648/Hex.zip";
    hash = "sha256-3GBGh51pBTsXZqPk3WfqqFcmEEspTq5u+CvpVVdApkg=";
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
