#!/usr/bin/env bash
# Registers the native messaging host so the extension can start the agent itself.
# Run once (again if you move this folder or switch Node versions).
set -euo pipefail

HOST_NAME="com.mpokket.mf_agent"
EXT_ID="dnebnghnbfpdcldfjnelkecgpdacajpi" # fixed by "key" in chrome-extension/manifest.json
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node not found on PATH"; exit 1; }

# Chrome starts hosts with a bare environment (no nvm), so pin the absolute node path.
cat > "$DIR/run-host.sh" <<EOF
#!/usr/bin/env bash
exec "$NODE" "$DIR/host.js"
EOF
chmod +x "$DIR/run-host.sh"

MANIFEST=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Starts the MF override agent",
  "path": "$DIR/run-host.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
)

for d in "$HOME/.config/google-chrome" "$HOME/.config/chromium" "$HOME/.config/BraveSoftware/Brave-Browser"; do
  if [ -d "$d" ]; then
    mkdir -p "$d/NativeMessagingHosts"
    echo "$MANIFEST" > "$d/NativeMessagingHosts/$HOST_NAME.json"
    echo "Installed for $d"
  fi
done
echo "Done. Reload the extension in chrome://extensions."
