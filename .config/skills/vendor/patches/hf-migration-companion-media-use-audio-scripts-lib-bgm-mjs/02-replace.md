  // Prefer Lyria when configured and google-genai is installed, else local
  // MusicGen when its packages are installed. Missing packages are reported.
  const useLyria = lyriaConfigured && pyOk(LYRIA_PY_PROBE);
