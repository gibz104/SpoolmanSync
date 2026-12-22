#!/bin/bash

# SpoolmanSync Home Assistant Entrypoint
# Initializes HA config on first run and starts Home Assistant

set -e

CONFIG_DIR="/config"
DEFAULT_CONFIG_DIR="/default_config"

echo "=== SpoolmanSync Home Assistant Starting ==="
echo "Config dir: $CONFIG_DIR"
echo "Default config dir: $DEFAULT_CONFIG_DIR"

# Debug: Show what's in default_config
echo "Contents of $DEFAULT_CONFIG_DIR:"
ls -la "$DEFAULT_CONFIG_DIR/" 2>/dev/null || echo "  (empty or not found)"

if [ -d "$DEFAULT_CONFIG_DIR/custom_components" ]; then
    echo "Contents of $DEFAULT_CONFIG_DIR/custom_components:"
    ls -la "$DEFAULT_CONFIG_DIR/custom_components/" 2>/dev/null || echo "  (empty)"
fi

# First run detection - if no configuration.yaml exists in /config
if [ ! -f "$CONFIG_DIR/configuration.yaml" ]; then
    echo "=== First run detected - initializing configuration ==="

    # Copy default config files
    echo "Copying configuration.yaml..."
    cp "$DEFAULT_CONFIG_DIR/configuration.yaml" "$CONFIG_DIR/configuration.yaml"

    echo "Copying automations.yaml..."
    cp "$DEFAULT_CONFIG_DIR/automations.yaml" "$CONFIG_DIR/automations.yaml"

    # Note: We don't pre-seed .storage files - HA will create them during onboarding
    # This is more reliable than trying to pre-seed auth files

    # Copy bundled custom_components (bambu_lab, ha_creality_ws)
    echo "Copying custom_components..."
    mkdir -p "$CONFIG_DIR/custom_components"
    if [ -d "$DEFAULT_CONFIG_DIR/custom_components" ]; then
        cp -rv "$DEFAULT_CONFIG_DIR/custom_components/"* "$CONFIG_DIR/custom_components/" || echo "Warning: custom_components copy had issues"
    else
        echo "WARNING: No custom_components found in $DEFAULT_CONFIG_DIR"
    fi

    echo "=== Configuration initialized ==="
else
    echo "Existing configuration found, skipping initialization"
fi

# Keep bundled integrations current on every start.
# On first run they are copied above. On later runs (e.g. after pulling a newer
# SpoolmanSync image, which is rebuilt with the latest ha-bambulab), refresh the
# integrations we bundle whenever the bundled version is newer than what is
# installed. This is what lets embedded-mode users receive ha-bambulab fixes by
# just updating the image, with no manual steps. We never downgrade, so newer
# versions installed via the Home Assistant Marketplace are preserved.
# This block is best-effort and must never stop Home Assistant from starting:
# every command is guarded and the calls below are wrapped in `|| true`.
update_bundled_integration() {
    local name="$1"
    local src="$DEFAULT_CONFIG_DIR/custom_components/$name"
    local dst="$CONFIG_DIR/custom_components/$name"

    [ -d "$src" ] || return 0
    mkdir -p "$CONFIG_DIR/custom_components" 2>/dev/null || true

    if [ ! -d "$dst" ]; then
        echo "Installing bundled integration: $name"
        cp -r "$src" "$dst" 2>/dev/null || echo "Warning: failed to install $name"
        return 0
    fi

    # Only update when the bundled version is strictly newer (never downgrade).
    # Pre-releases (e.g. 3.0.2-beta5) sort below the matching stable release
    # (3.0.2) and above earlier stables (3.0.1), so Marketplace beta users still
    # upgrade cleanly once the final stable release is bundled.
    # Any failure (no python, bad/missing json, non-numeric custom version like
    # "main") falls back to "keep" so custom installs are never overwritten.
    local decision
    decision=$(python3 -c '
import json, re, sys
def read_ver(p):
    try:
        with open(p) as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return None
        v = data.get("version")
        return v.strip() if isinstance(v, str) and v.strip() else None
    except Exception:
        return None
def parse_pep440(v):
    if not v:
        return None
    try:
        from packaging.version import Version
        return Version(v)
    except Exception:
        return None
def parse_fallback(v):
    if not v:
        return None
    s = v.lstrip("vV").split("+", 1)[0].strip()
    m = re.match(r"^(\d+(?:\.\d+)*)(.*)$", s)
    if not m:
        return None
    core = [int(x) for x in m.group(1).split(".")]
    while len(core) > 1 and core[-1] == 0:
        core.pop()
    rest = m.group(2).strip()
    if not rest:
        return (tuple(core), 4, ())
    pm = re.match(r"^[-._]?(dev|alpha|a|beta|b|rc|pre|post|p)[-._]?(\d*)$", rest, re.IGNORECASE)
    if not pm:
        return None
    ranks = {"dev": 0, "a": 1, "alpha": 1, "b": 2, "beta": 2, "rc": 3, "pre": 3, "post": 5, "p": 5}
    rank = ranks[pm.group(1).lower()]
    num = (int(pm.group(2)),) if pm.group(2) else (0,)
    return (tuple(core), rank, num)
bv, iv = read_ver(sys.argv[1]), read_ver(sys.argv[2])
bp, ip = parse_pep440(bv), parse_pep440(iv)
if bp is not None and ip is not None:
    print("update" if bp > ip else "keep")
else:
    bf, if_ = parse_fallback(bv), parse_fallback(iv)
    print("update" if (bf is not None and if_ is not None and bf > if_) else "keep")
' "$src/manifest.json" "$dst/manifest.json" 2>/dev/null || echo keep)

    if [ "$decision" = "update" ]; then
        echo "Updating bundled integration: $name (bundle is newer than installed)"
        # Staged outside custom_components, where Home Assistant would load a
        # leftover copy as another integration, and the installed copy is moved
        # aside rather than deleted, so a swap that fails half way can be undone
        # instead of leaving Home Assistant without the integration.
        local staging="$CONFIG_DIR/.spoolmansync-staging"
        rm -rf "$staging" "$dst.ssupdate" 2>/dev/null || true
        mkdir -p "$staging" 2>/dev/null || true
        if cp -r "$src" "$staging/$name" 2>/dev/null && mv "$dst" "$staging/$name.previous" 2>/dev/null; then
            if ! mv "$staging/$name" "$dst" 2>/dev/null; then
                echo "Warning: could not swap in updated $name, restoring the installed version"
                mv "$staging/$name.previous" "$dst" 2>/dev/null || cp -r "$src" "$dst" 2>/dev/null \
                    || echo "ERROR: $name could not be restored; restart to try again"
            fi
        else
            echo "Warning: could not stage updated $name, keeping existing version"
        fi
        rm -rf "$staging" 2>/dev/null || true
    else
        echo "Bundled integration $name is current"
    fi
    return 0
}

if [ -d "$DEFAULT_CONFIG_DIR/custom_components" ]; then
    update_bundled_integration "bambu_lab" || true
    update_bundled_integration "ha_creality_ws" || true
fi

# Verify what we have in config
echo "=== Verification ==="
echo "Contents of $CONFIG_DIR:"
ls -la "$CONFIG_DIR/" 2>/dev/null

if [ -d "$CONFIG_DIR/custom_components" ]; then
    echo "Contents of $CONFIG_DIR/custom_components:"
    ls -la "$CONFIG_DIR/custom_components/" 2>/dev/null
fi

if [ -d "$CONFIG_DIR/.storage" ]; then
    echo "Contents of $CONFIG_DIR/.storage:"
    ls -la "$CONFIG_DIR/.storage/" 2>/dev/null
fi

echo "=== Starting Home Assistant ==="

# Start Home Assistant with the original init script
exec /init
