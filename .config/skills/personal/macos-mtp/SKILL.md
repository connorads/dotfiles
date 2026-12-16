---
name: macos-mtp
description: >-
  Lists, uploads, downloads, and deletes files on USB-connected MTP devices
  from macOS using Calibre's bundled libmtp driver. Use when a Kindle, Android
  phone, e-reader, or camera is plugged into a Mac over USB but does not appear
  in /Volumes or Finder, or when copying files, plugins, or backups to an MTP
  device from the terminal. Not for USB mass storage drives that mount under
  /Volumes, or wireless transfers over SSH and WebDAV.
compatibility: Requires macOS with Calibre installed (calibre-debug on PATH or in /Applications/calibre.app).
---

# macOS MTP Transfers

Run one atomic script command per USB connection. macOS never mounts MTP
devices under `/Volumes`, and crashing mid-session drops fragile USB hub links
and forces the user to unplug and replug.

## Check the USB bus first

Before invoking MTP, confirm the device is visible on USB:

```sh
ioreg -p IOUSB -w0
```

- Present in `ioreg` and absent from `/Volumes` confirms an MTP device.
- Absent from `ioreg` means a cable, USB hub, sleep state, or macOS accessory
  approval issue. Ask the user to wake and unlock the device (and on Kindles
  running KOReader, exit to the stock home screen first) before retrying.

## Run the bundled MTP tool

Execute `scripts/mtp.py` rather than writing ad-hoc `calibre-debug -c`
snippets. It re-execs under `calibre-debug -e`, bypasses Calibre's device
ignore list in memory without modifying Calibre preferences, suppresses
Calibre's metadata noise, emits bounded JSON on stdout, and ejects cleanly in
`finally`.

```sh
# Inspect connected MTP device and free space
scripts/mtp.py info

# List root or a subfolder (default limit 200 entries)
scripts/mtp.py ls
scripts/mtp.py ls /koreader/plugins

# Create a directory (and any missing parents)
scripts/mtp.py mkdir /books

# Upload a single file or a whole directory tree atomically
scripts/mtp.py put ./local-plugin /koreader/plugins/my.koplugin

# Download a file or directory tree (pass --force to overwrite local files)
scripts/mtp.py get /documents/book.epub ./backup/book.epub

# Delete a remote file or folder (--yes required)
scripts/mtp.py rm /update.bin --yes
```

Pass `--serial <prefix>` when multiple MTP devices are attached, `--storage N`
to target secondary storage (such as an SD card), and `--exclude GLOB`
(repeatable) on `put` to skip extra files beyond the built-in `.DS_Store`,
`__pycache__`, and `.git` exclusions.

## Handle missing prerequisites and failures

- If `scripts/mtp.py` reports `calibre-debug` missing, ask the user before
  installing Calibre (`brew install --cask calibre`) or `libmtp`
  (`brew install libmtp`).
- If `put` or `ls` exits with `no_device`, check `ioreg -p IOUSB -w0` before
  retrying; a hub drop requires replugging the cable.
- Batch related directory uploads into one `put` call on a local staging folder
  so the whole transfer completes in a single MTP open/eject cycle.
