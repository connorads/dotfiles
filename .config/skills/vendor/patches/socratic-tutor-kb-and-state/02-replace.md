- "save state" - write progress (topic, target level, subskill levels with last-checked
  dates, misconceptions, and next review focus) to
  `~/.local/state/socratic-tutor/<slug>.md` (also update it after the diagnostic, when
  pausing, or on completion) and emit a compact portable state block for pasting
  elsewhere
- "resume <topic>" / "resume from:" - restore state from
  `~/.local/state/socratic-tutor/<slug>.md` or a pasted state block and continue where
  it left off
