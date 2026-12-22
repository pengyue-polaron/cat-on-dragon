#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/cat-on-dragon"
NODE_BIN="$(command -v node)"
CODEX_BIN=""

NO_BUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_DIR="$2"
      shift 2
      ;;
    --node)
      NODE_BIN="$2"
      shift 2
      ;;
    --codex-bin)
      CODEX_BIN="$2"
      shift 2
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: ./scripts/install.sh [--target <plugin-dir>] [--node <node-bin>] [--codex-bin <codex-bin>] [--no-build]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "${NO_BUILD}" -eq 0 && -f "${REPO_DIR}/package.json" && -d "${REPO_DIR}/node_modules" ]]; then
  echo "Building cat-on-dragon bundles..."
  (cd "${REPO_DIR}" && npm run build)
elif [[ ! -f "${REPO_DIR}/dist/server.cjs" || ! -f "${REPO_DIR}/dist/worker.cjs" ]]; then
  echo "Building cat-on-dragon bundles..."
  (cd "${REPO_DIR}" && npm run build)
fi

mkdir -p "${TARGET_DIR}/dist" "${TARGET_DIR}/assets" "${TARGET_DIR}/rules" "${TARGET_DIR}/skills/cat-on-dragon"
cp "${REPO_DIR}/plugin.json" "${TARGET_DIR}/plugin.json"
cp "${REPO_DIR}/LICENSE" "${TARGET_DIR}/LICENSE"
cp "${REPO_DIR}/README.md" "${TARGET_DIR}/README.md"
cp -r "${REPO_DIR}/assets/." "${TARGET_DIR}/assets/"
cp "${REPO_DIR}/rules/AGENTS.md" "${TARGET_DIR}/rules/AGENTS.md"
cp "${REPO_DIR}/skills/cat-on-dragon/SKILL.md" "${TARGET_DIR}/skills/cat-on-dragon/SKILL.md"
# Detached workers may start during an upgrade. Publish complete files only.
for bundle in worker.cjs server.cjs; do
  dest="${TARGET_DIR}/dist/${bundle}"
  cmp -s "${REPO_DIR}/dist/${bundle}" "$dest" && continue
  tmp="$(mktemp "${dest}.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  cp "${REPO_DIR}/dist/${bundle}" "$tmp"
  mv -f "$tmp" "$dest"
  trap - EXIT
done

"${NODE_BIN}" - "${TARGET_DIR}" "${NODE_BIN}" "${CODEX_BIN}" "$REPO_DIR" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [targetDir, nodeBin, codexBin, repoDir] = process.argv.slice(2);
const serverCjs = path.resolve(targetDir, "dist/server.cjs");
const cfg = JSON.parse(fs.readFileSync(path.join(repoDir, "mcp_config.json"), "utf8"));
const dragon = cfg.mcpServers.dragon;
dragon.command = nodeBin;
dragon.args = [serverCjs];
const dest = path.join(targetDir, "mcp_config.json");
const prior = fs.existsSync(dest) ? JSON.parse(fs.readFileSync(dest, "utf8")).mcpServers?.dragon : null;
if (prior?.env) dragon.env = prior.env;
if (codexBin) dragon.env = { ...dragon.env, CRD_CODEX_BIN: codexBin };
const content = JSON.stringify(cfg, null, 2) + "\n";
if (!prior || fs.readFileSync(dest, "utf8") !== content) {
  const tmp = dest + "." + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, dest);
}

JS

echo "Installed cat-on-dragon into ${TARGET_DIR}"
echo "Existing sessions keep their MCP server. After a server upgrade, use /mcp and Restart cat-on-dragon_dragon when idle."
