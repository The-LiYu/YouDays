#!/usr/bin/env bash
set -euo pipefail

if [ -z "${GITEE_TOKEN:-}" ]; then
  echo "::warning::未配置 GITEE_TOKEN，跳过 Gitee Release 同步"
  exit 0
fi

GH_OWNER="The-LiYu"
GH_REPO="YouDays"
GITEE_OWNER="${GITEE_OWNER:-The_Liyu}"
GITEE_REPO="${GITEE_REPO:-you-days}"
API="https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

gh api "repos/${GH_OWNER}/${GH_REPO}/releases?per_page=100" > "$TMP/releases.json"
COUNT="$(jq 'length' "$TMP/releases.json")"
if [ "$COUNT" -eq 0 ]; then
  echo "没有可同步的 GitHub Release"
  exit 0
fi

for ((i = 0; i < COUNT; i++)); do
  TAG="$(jq -r ".[$i].tag_name // empty" "$TMP/releases.json")"
  [ -n "$TAG" ] || continue
  NAME="$(jq -r ".[$i].name // .[$i].tag_name" "$TMP/releases.json")"
  BODY="$(jq -r ".[$i].body // \"\"" "$TMP/releases.json")"
  PRE="$(jq -r ".[$i].prerelease" "$TMP/releases.json")"
  SHA="$(git rev-parse "${TAG}^{commit}" 2>/dev/null || git rev-parse HEAD)"
  echo "同步 Release: $TAG"

  CODE="$(curl -sS -o "$TMP/rel.json" -w '%{http_code}' -G \
    --data-urlencode "access_token=${GITEE_TOKEN}" \
    "${API}/releases/tags/${TAG}" || true)"
  REL_ID=""
  if [ "$CODE" = "200" ]; then
    REL_ID="$(jq -r '.id // empty' "$TMP/rel.json" 2>/dev/null || true)"
  fi
  if [ -n "$REL_ID" ]; then
    CODE="$(curl -sS -o "$TMP/resp.json" -w '%{http_code}' -X PATCH "${API}/releases/${REL_ID}" \
      --form-string "access_token=${GITEE_TOKEN}" \
      --form-string "tag_name=${TAG}" \
      --form-string "name=${NAME}" \
      --form-string "body=${BODY}" \
      --form-string "prerelease=${PRE}" || true)"
    if [ "$CODE" != "200" ]; then
      echo "更新 Gitee Release 失败（HTTP ${CODE}）：$(cat "$TMP/resp.json")"
      exit 1
    fi
  elif [ "$CODE" = "404" ] || [ "$CODE" = "200" ]; then
    CODE="$(curl -sS -o "$TMP/rel.json" -w '%{http_code}' -X POST "${API}/releases" \
      --form-string "access_token=${GITEE_TOKEN}" \
      --form-string "tag_name=${TAG}" \
      --form-string "name=${NAME}" \
      --form-string "body=${BODY}" \
      --form-string "prerelease=${PRE}" \
      --form-string "target_commitish=${SHA}" || true)"
    if [ "$CODE" != "201" ] && [ "$CODE" != "200" ]; then
      echo "创建 Gitee Release 失败（HTTP ${CODE}）：$(cat "$TMP/rel.json")"
      exit 1
    fi
    REL_ID="$(jq -r '.id // empty' "$TMP/rel.json" 2>/dev/null || true)"
  else
    echo "查询 Gitee Release 失败（HTTP ${CODE}）：$(cat "$TMP/rel.json")"
    exit 1
  fi
  [ -n "$REL_ID" ] || { echo "Gitee Release 没有返回 id"; exit 1; }

  CODE="$(curl -sS -o "$TMP/files.json" -w '%{http_code}' -G \
    --data-urlencode "access_token=${GITEE_TOKEN}" \
    "${API}/releases/${REL_ID}/attach_files?per_page=100" || true)"
  if [ "$CODE" != "200" ]; then
    echo "[]" > "$TMP/files.json"
  fi

  while IFS= read -r ASSET; do
    [ -n "$ASSET" ] || continue
    if jq -e --arg n "$ASSET" '.[]? | select(.name == $n)' "$TMP/files.json" > /dev/null 2>&1; then
      echo "  附件已存在: ${ASSET}"
      continue
    fi
    rm -rf "$TMP/download"
    mkdir -p "$TMP/download"
    gh release download "$TAG" --repo "${GH_OWNER}/${GH_REPO}" --pattern "$ASSET" --dir "$TMP/download"
    FILE="$TMP/download/${ASSET}"
    CODE="$(curl -sS -o "$TMP/upload.json" -w '%{http_code}' -X POST \
      "${API}/releases/${REL_ID}/attach_files" \
      --form-string "access_token=${GITEE_TOKEN}" \
      -F "file=@${FILE}")"
    if [ "$CODE" != "201" ] && [ "$CODE" != "200" ]; then
      echo "上传 Gitee 附件失败（HTTP ${CODE}）：$(cat "$TMP/upload.json")"
      exit 1
    fi
    echo "  已上传附件: ${ASSET}"
  done < <(jq -r ".[$i].assets[]?.name" "$TMP/releases.json")
done
