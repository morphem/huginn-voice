#!/bin/sh
# Install (or update) the OpenCode Desktop (Rune) side of huginn-voice on Windows, from WSL.
#
#   sh scripts/install-desktop.sh            from a clone in WSL
#
# OpenCode Desktop loads GUI plugins from its own Windows server, which reads only the Windows
# %USERPROFILE%\.config\opencode\opencode.json. So this script copies the plugin.toml + CommonJS
# sources and Windows mic helper to %USERPROFILE%\.local\share\huginn-voice-desktop and lists that
# folder in the Windows config. No build step is required.
#
# Needs the key in ~/.config/huginn-voice/env or ~/.huginn-env.
set -e
src=$(cd "$(dirname "$0")/.." && pwd)

cmd=$(command -v cmd.exe || echo /mnt/c/Windows/System32/cmd.exe)
win_home=$(cd /mnt/c 2>/dev/null; "$cmd" /c 'echo %USERPROFILE%' 2>/dev/null | tr -d '\r')
[ -n "$win_home" ] || { echo "cmd.exe did not answer: run this in WSL" >&2; exit 1; }
home=$(wslpath "$win_home")
dest="$home/.local/share/huginn-voice-desktop"
cfg="$home/.config/opencode/opencode.json"

mkdir -p "$dest/gui/icons" "$(dirname "$cfg")"

# Wake the Windows server so file watchers pick up updated plugin files.
cli=$(ls -d "$home"/AppData/Roaming/rune-opencode.stable/cli/*/opencode-cli.exe \
            "$home"/AppData/Roaming/ai.opencode.desktop/cli/*/opencode-cli.exe 2>/dev/null | sort -V | tail -1)
if [ -n "$cli" ]; then
  (cd /mnt/c && timeout 60 "$cli" api get /api/plugin >/dev/null 2>&1) || true
  sleep 1
fi

rm -rf "$dest/dist"
cp "$src/desktop/package.json" "$dest/package.json"
cp "$src/desktop/gui/plugin.toml" "$dest/gui/plugin.toml"
cp "$src/desktop/gui/"*.js "$dest/gui/"
cp "$src/desktop/gui/icons/"*.svg "$dest/gui/icons/"
cp "$src/windows/huginn-win-mic.ps1" "$dest/huginn-win-mic.ps1"

python3 - "$cfg" "$win_home\\.local\\share\\huginn-voice-desktop" "$src" <<'PY'
import json, sys
path, entry, clone = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {"$schema": "https://opencode.ai/config.json"}
def name(p):
    return p.get("package", "") if isinstance(p, dict) else p
keep, opts = [], None
for p in cfg.get("plugins", []):
    if "huginn-voice" in name(p):
        if isinstance(p, dict) and p.get("options"):
            opts = p["options"]    # keep the options already set
        continue
    keep.append(p)
opts = opts or {}
opts.setdefault("ear", clone + "/bin/huginn-ear.py")
opts["win_mic_script"] = entry + "\\huginn-win-mic.ps1"
keep.append({"package": entry, "options": opts})
cfg["plugins"] = keep
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
print(f"{path}: huginn-voice -> {entry}")
PY

echo "Done. Open Settings > Extensions > Plugins in OpenCode Desktop to approve/enable Huginn Voice if prompted."
