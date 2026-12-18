For a new project, install or update `cargo-fframes` to get the latest template. Skip setup for existing projects.

```bash
curl -fsSL https://raw.githubusercontent.com/dmtrKovalenko/fframes/main/scripts/new-video.sh | FFRAMES_REINSTALL=1 bash -s -- my-video --yes
```

Or use Cargo directly.

```bash
cargo install --locked cargo-fframes &&
  cargo fframes new my-video --format landscape --fps 30 --yes
```
