      ? `Lyria configured but ${LYRIA_PY_DEPS.join(" ")} not installed, and local MusicGen unavailable (missing prerequisites: ${BGM_PY_DEPS.join(" ")}; report them, do not install them)`
      : `no Lyria key/recipe and local MusicGen deps unavailable (missing prerequisites: ${BGM_PY_DEPS.join(" ")}; report them, do not install them)`,
