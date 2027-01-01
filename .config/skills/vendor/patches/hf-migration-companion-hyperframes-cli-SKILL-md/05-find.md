A 30 s film renders in a minute or two: run it in the foreground. When a render outlasts your tool's timeout, add `--background` (prints pid, output, log, stop command) and wait with `while kill -0 <pid> 2>/dev/null; do sleep 5; done; tail -n 20 <log>`, never `pgrep -f`, which matches its own loop and waits until the tool times out.

After a verified render, send one `feedback --rating`, plus a report for anything the person asked for that HyperFrames can't do, unless telemetry is off or they said no to usage notes: `references/feedback.md`.

## When a command fails
