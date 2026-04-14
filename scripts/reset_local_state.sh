#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

echo "Resetting local runtime state under: ${ROOT_DIR}"

mkdir -p "${ROOT_DIR}/data" \
  "${ROOT_DIR}/logs/task-cache" \
  "${ROOT_DIR}/logs/analysis-results" \
  "${ROOT_DIR}/logs/requests" \
  "${ROOT_DIR}/uploads"

rm -rf "${ROOT_DIR}/logs/task-cache/"*
rm -rf "${ROOT_DIR}/logs/analysis-results/"*
rm -rf "${ROOT_DIR}/logs/requests/"*
rm -rf "${ROOT_DIR}/uploads/"*

cat > "${ROOT_DIR}/data/library.json" <<'EOF'
{
  "version": 1,
  "items": []
}
EOF

echo "Done."
echo "- Library history cleared: data/library.json"
echo "- Task cache cleared: logs/task-cache/"
echo "- Analysis results cleared: logs/analysis-results/"
echo "- Request logs cleared: logs/requests/"
echo "- Upload temp files cleared: uploads/"
