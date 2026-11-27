# The command pedal emits F18

> Left-pedal mapping superseded by [0027](0027-left-pedal-emits-shift-enter.md). The Handsfree command helper still listens for F18, which Caps Lock sends on the MacBook Air.

The left pedal emits F18 while held. The helper records through Hex on key down
and transcribes on key up. Centre Right Option and right Enter retain their actions.
`pedal-flash` writes all three mappings together and checks their readback.

## Alternatives considered

Right Control loses because it holds the Control modifier during recording.
That changes the meaning of clicks and other keys. F18 provides press and release
without a modifier, and requires no physical keyboard key.
