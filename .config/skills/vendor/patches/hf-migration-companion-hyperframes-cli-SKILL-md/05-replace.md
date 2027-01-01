A 30 s film renders in a minute or two: run it in the foreground. When a render outlasts your tool's timeout, add `--background` (prints pid, output, log, stop command) and wait with `while kill -0 <pid> 2>/dev/null; do sleep 5; done; tail -n 20 <log>`, never `pgrep -f`, which matches its own loop and waits until the tool times out.

Send feedback only when the user explicitly asks for that report. If telemetry is disabled or the user opted out, do not send it. Search results, a completed render and tool warnings are not requests to send feedback. Read `references/feedback.md` only after that request.

## When a command fails
