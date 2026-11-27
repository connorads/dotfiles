{
  lib,
  stdenvNoCC,
  fetchFromGitHub,
}:

stdenvNoCC.mkDerivation rec {
  pname = "lumina-sfx";
  version = "1.5.0";

  src = fetchFromGitHub {
    owner = "LuminaBench";
    repo = "lumina-sfx";
    rev = "v${version}";
    hash = "sha256-xCeotnPOUNHAEK1yv9pk3UEXennRkbxzCAQQm066j7c=";
  };

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/share/lumina-sfx
    cp -r \
      engine \
      scripts \
      adapters \
      sources \
      recipes \
      references \
      qa \
      catalog.json \
      package.json \
      LICENSE \
      $out/share/lumina-sfx/
    runHook postInstall
  '';

  meta = {
    description = "Offline sound studio and recipe bank for coding agents";
    homepage = "https://github.com/LuminaBench/lumina-sfx";
    license = lib.licenses.unfreeRedistributable;
    platforms = lib.platforms.all;
  };
}
