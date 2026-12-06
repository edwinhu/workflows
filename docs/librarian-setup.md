# Librarian setup

The `librarian` agent (`user-agents/librarian.md`) searches through these CLIs. It checks each with
`command -v` on first invocation and skips a missing tier, saying so in its report. This table is
for the human installing them; it lives here so the agent does not re-read it on every spawn.

| CLI | Purpose | Install |
|-----|---------|---------|
| `nlm` | NotebookLM | `go install github.com/tmc/nlm/cmd/nlm@latest`, then symlink to `~/.local/bin/` (or install from the Nix profile) |
| `readwise` | Official Readwise CLI (search, list, get, save, move, tags, highlights, export) | `npm install -g @readwise/cli`, then `readwise login-with-token <token>` |
| `readwise-custom` | Custom Readwise CLI (chat/RAG, prune, upload, ghostread, keyword search) | Build from `~/projects/readwise-cli/`, then symlink to `~/.local/bin/readwise-custom` |
| `scholar` | Google Scholar | Build from `~/projects/google-scholar-cli/`, then symlink to `~/.local/bin/` |
| `gws` | Google Drive paper search | Nix package: nix-darwin on macOS, home-manager or `nix profile` on Linux (`~/.nix-profile/bin/gws`); any install that puts `gws` on `PATH` works |
| `consensus` | Consensus.app paper search | Build from `~/projects/consensus-cli/` (`bun run build`), then symlink `consensus` to `~/.local/bin/`; needs a signed-in Chrome on CDP port 9250 |
