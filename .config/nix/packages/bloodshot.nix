{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  makeFontsConf,
  writeText,
  ffmpeg_8-full,
  vulkan-loader,
  mesa,
  libGL,
  libGLU,
  cairo,
  fribidi,
  freetype,
  harfbuzz,
  fontconfig,
  libpng,
  libexif,
  zlib,
  wayland,
  libxkbcommon,
  libxcb,
  noto-fonts,
  dejavu_fonts,
  liberation_ttf,
}:

let
  pins = (builtins.fromJSON (builtins.readFile ./pins.json)).packages;
  pin = pins."bloodshot-${stdenv.hostPlatform.system}" or null;
  isLinux = stdenv.hostPlatform.isLinux;
  isDarwin = stdenv.hostPlatform.isDarwin;

  baseFontsConf = makeFontsConf {
    fontDirectories = [
      noto-fonts
      dejavu_fonts
      liberation_ttf
    ];
  };

  fontsConf = writeText "bloodshot-fonts.conf" ''
    <?xml version="1.0"?>
    <!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
    <fontconfig>
      <include>${baseFontsConf}</include>
      <dir prefix="xdg">bloodshot/fonts</dir>
      <alias binding="strong">
        <family>sans-serif</family>
        <prefer><family>Noto Sans</family><family>DejaVu Sans</family></prefer>
      </alias>
    </fontconfig>
  '';
in
stdenv.mkDerivation {
  pname = "bloodshot";
  version = if pin != null then pin.version else "0.0.0";

  src =
    if pin != null then
      fetchurl {
        inherit (pin) url hash;
      }
    else
      throw "bloodshot: unsupported system ${stdenv.hostPlatform.system}";

  sourceRoot = ".";

  nativeBuildInputs = lib.optionals isLinux [
    autoPatchelfHook
    makeWrapper
  ];

  buildInputs = lib.optionals isLinux [
    stdenv.cc.cc.lib
    ffmpeg_8-full
    libGLU
    cairo
    fribidi
    freetype
    harfbuzz
    fontconfig
    libpng
    libexif
    zlib
    wayland
    libxkbcommon
    libxcb
  ];

  # wgpu-native is statically linked into bloodshot and dlopens Vulkan at runtime.
  runtimeDependencies = lib.optionals isLinux [
    vulkan-loader
    mesa
    libGL
  ];

  dontConfigure = true;
  dontBuild = true;
  # Keep Apple Developer ID signature and notarization intact on macOS.
  dontStrip = isDarwin;
  dontFixup = isDarwin;

  installPhase = ''
    runHook preInstall
    install -Dm755 bloodshot "$out/bin/bloodshot"
    for doc in LICENSE THIRD-PARTY-NOTICES.md; do
      if [ -f "$doc" ]; then
        install -Dm644 "$doc" "$out/share/doc/bloodshot/$doc"
      fi
    done
    runHook postInstall
  '';

  postFixup = lib.optionalString isLinux ''
    wrapProgram "$out/bin/bloodshot" \
      --set-default FONTCONFIG_FILE "${fontsConf}" \
      --run 'if [ -z "''${VK_DRIVER_FILES:-}" ] && [ -z "''${VK_ICD_FILENAMES:-}" ] && [ ! -d /run/opengl-driver/share/vulkan/icd.d ] && [ ! -d /usr/share/vulkan/icd.d ]; then export VK_DRIVER_FILES="${mesa}/share/vulkan/icd.d"; fi'
  '';

  meta = {
    description = "Code-first deterministic film studio";
    homepage = "https://github.com/anomalyco/bloodshot";
    license = lib.licenses.mit;
    mainProgram = "bloodshot";
    platforms = [
      "aarch64-darwin"
      "x86_64-linux"
    ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
