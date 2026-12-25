{
  lib,
  llvmPackages_20,
  mkShell,
  symlinkJoin,
  makeFontsConf,
  writeText,
  pkg-config,
  shaderc,
  rsync,
  util-linux,
  unzip,
  xz,
  curl,
  ffmpeg_8-full,
  wgpu-native,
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
  icu,
  zlib,
  wayland,
  libxkbcommon,
  libx11,
  libxcb,
  dbus,
  noto-fonts,
  dejavu_fonts,
  liberation_ttf,
}:

let
  # scripts/lib/env.sh expects include/ and lib/ under one WGPU_HOME prefix;
  # nixpkgs splits wgpu-native across out and dev.
  wgpuHome = symlinkJoin {
    name = "wgpu-native-home-${wgpu-native.version}";
    paths = [
      wgpu-native
      wgpu-native.dev
    ];
  };

  baseFontsConf = makeFontsConf {
    fontDirectories = [
      noto-fonts
      dejavu_fonts
      liberation_ttf
    ];
  };

  # scripts/fonts-linux.conf reads /etc/fonts/fonts.conf, which on headless
  # NixOS lacks the fixture fonts.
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

  runtimeLibs = [
    ffmpeg_8-full
    wgpu-native
    vulkan-loader
    mesa
    libGL
    libGLU
    cairo
    fribidi
    freetype
    harfbuzz
    fontconfig
    libpng
    libexif
    icu
    zlib
    wayland
    libxkbcommon
    libx11
    libxcb
    dbus
  ];

  extraIncludes = [
    "${freetype.dev}/include/freetype2"
    "${harfbuzz.dev}/include/harfbuzz"
    "${fribidi.dev}/include/fribidi"
    "${dbus.dev}/include/dbus-1.0"
    "${dbus.lib}/lib/dbus-1.0/include"
  ];
in
(mkShell.override { inherit (llvmPackages_20) stdenv; }) {
  # Nix's default _FORTIFY_SOURCE triggers -Werror on unoptimised C builds.
  hardeningDisable = [ "fortify" ];

  nativeBuildInputs = [
    pkg-config
    shaderc
    rsync
    util-linux
    unzip
    xz
    curl
  ];

  buildInputs = runtimeLibs;

  BLOOD_CC = "clang";
  BLOODSHOT_CC = "clang";
  WGPU_HOME = "${wgpuHome}";
  FONTCONFIG_FILE = "${fontsConf}";

  # src/package.blood and pkg/ui hardcode /usr/include/* subdirs absent on NixOS.
  NIX_CFLAGS_COMPILE = lib.concatMapStringsSep " " (dir: "-isystem ${dir}") extraIncludes;

  # Blood's test runner clears LD_LIBRARY_PATH, so compiled films and test
  # binaries need store rpaths baked in at link time.
  NIX_LDFLAGS = "-rpath ${lib.makeLibraryPath runtimeLibs}";

  shellHook = ''
    if [ -z "''${VK_DRIVER_FILES:-}" ] && [ -z "''${VK_ICD_FILENAMES:-}" ]; then
      if [ ! -d /run/opengl-driver/share/vulkan/icd.d ] && [ ! -d /usr/share/vulkan/icd.d ]; then
        export VK_DRIVER_FILES="${mesa}/share/vulkan/icd.d"
      fi
    fi
  '';
}
