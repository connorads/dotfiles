# The left pedal emits Shift+Enter

The left PCsensor pedal emits `l_shift+enter` (`Shift+Enter`) for newlines in chat
inputs. Centre emits Right Option (`r_alt`) for dictation, and right emits Enter.
`pedal-flash` writes all three mappings together and checks their readback.

## Alternatives considered

- **Keep F18 for Handsfree command recording.** Foot-pedal voice commands are out
  of regular use, so the left pedal is better spent on newlines. Caps Lock still
  emits F18 on the MacBook Air when needed.
- **Emit `Alt+Enter` (`l_alt+enter`).** `composer-keys` handles `Alt+Enter` in BB's
  composer and terminals accept it as `ESC \r`, but three mechanisms count against
  it here: Slack and Chrome web chats do not treat `Alt+Enter` as a newline, BB's
  Git Glance commit composer checks `!event.shiftKey` so `Alt+Enter` commits, and
  Hex binds `dictation_hotkey` to `option` (`side: any`, `double_tap_lock: true`),
  so tapping the left pedal twice for a blank line collides with the dictation
  modifier.
