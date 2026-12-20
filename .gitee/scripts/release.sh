#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

log() { printf '\n==> %s\n' "$*"; }

: "${YOUDI_GITEE_TOKEN:?缺少密文通用变量 YOUDI_GITEE_TOKEN}"
: "${YOUDI_KEYSTORE_BASE64:?缺少密文通用变量 YOUDI_KEYSTORE_BASE64}"
: "${YOUDI_KEYSTORE_PASSWORD:?缺少密文通用变量 YOUDI_KEYSTORE_PASSWORD}"
: "${YOUDI_KEY_ALIAS:?缺少密文通用变量 YOUDI_KEY_ALIAS}"
: "${YOUDI_KEY_PASSWORD:?缺少密文通用变量 YOUDI_KEY_PASSWORD}"

GITEE_OWNER="${GITEE_OWNER:-The_Liyu}"
GITEE_REPO="${GITEE_REPO:-you-days}"
GH_REPO_URL="https://github.com/The-LiYu/YouDays"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

download() {
  local url="$1" out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 20 "$url" -o "$out"
  else
    wget -q -O "$out" "$url"
  fi
}

log "安装 Node.js 22"
NODE_VERSION="22.12.0"
download "https://cdn.npmmirror.com/binaries/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" "$WORK/node22.tar.gz"
mkdir -p "$WORK/node22"
tar -xzf "$WORK/node22.tar.gz" -C "$WORK/node22" --strip-components=1
export PATH="$WORK/node22/bin:$PATH"
node -v
npm -v

log "版本校验"
VERSION="$(node -p "require('./手机端/native/package.json').version")"
TAG="v${VERSION}"
TAG_AT_HEAD="$(git tag --points-at HEAD 2>/dev/null | grep -E '^v' | head -n 1 || true)"
if [ -z "$TAG_AT_HEAD" ] && [[ "${GITEE_BRANCH:-}" == v* ]]; then
  TAG_AT_HEAD="$GITEE_BRANCH"
fi
if [ -n "$TAG_AT_HEAD" ] && [ "$TAG_AT_HEAD" != "$TAG" ]; then
  echo "Tag ${TAG_AT_HEAD} 与 package.json 版本 ${VERSION} 不一致" >&2
  exit 1
fi
echo "版本: ${VERSION}，Tag: ${TAG}"

log "安装 JDK 21"
download "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/21/jdk/x64/linux/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz" "$WORK/jdk21.tar.gz"
mkdir -p "$WORK/jdk21"
tar -xzf "$WORK/jdk21.tar.gz" -C "$WORK/jdk21" --strip-components=1
export JAVA_HOME="$WORK/jdk21"
export PATH="$JAVA_HOME/bin:$PATH"
java -version

log "安装 Android SDK 36"
export ANDROID_HOME="$WORK/android-sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
mkdir -p "$ANDROID_HOME/cmdline-tools"
download "https://mirrors.cloud.tencent.com/AndroidSDK/commandlinetools-linux-13114758_latest.zip" "$WORK/cmdline-tools.zip"
(cd "$ANDROID_HOME/cmdline-tools" && "$JAVA_HOME/bin/jar" xf "$WORK/cmdline-tools.zip")
mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
export SDK_TEST_BASE_URL="https://mirrors.cloud.tencent.com/AndroidSDK/"
SDKMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
yes | bash "$SDKMANAGER" --sdk_root="$ANDROID_HOME" --licenses >/dev/null || true
yes | bash "$SDKMANAGER" --sdk_root="$ANDROID_HOME" "platforms;android-36" "build-tools;36.0.0" "platform-tools"

log "同步 Capacitor 并构建 Release APK"
npm config set registry https://registry.npmmirror.com
cd "$ROOT/手机端/native"
npm ci --no-audit --no-fund
./node_modules/.bin/cap sync android

log "安装 Gradle 8.14.3"
download "https://mirrors.cloud.tencent.com/gradle/gradle-8.14.3-bin.zip" "$WORK/gradle.zip"
mkdir -p "$WORK/gradle"
(cd "$WORK/gradle" && "$JAVA_HOME/bin/jar" xf "$WORK/gradle.zip")

cat > "$WORK/mirror.init.gradle" <<'GRADLE'
allprojects {
    buildscript {
        repositories {
            maven { url = 'https://maven.aliyun.com/repository/google' }
            maven { url = 'https://maven.aliyun.com/repository/public' }
            maven { url = 'https://maven.aliyun.com/repository/gradle-plugin' }
        }
    }
    repositories {
        maven { url = 'https://maven.aliyun.com/repository/google' }
        maven { url = 'https://maven.aliyun.com/repository/public' }
    }
}
GRADLE

log "解码签名证书"
printf '%s' "$YOUDI_KEYSTORE_BASE64" | base64 -d > "$WORK/youri-release.keystore"
export YOUDI_KEYSTORE_FILE="$WORK/youri-release.keystore"

cd "$ROOT/手机端/native/android"
sh "$WORK/gradle/gradle-8.14.3/bin/gradle" --no-daemon \
  --init-script "$WORK/mirror.init.gradle" assembleRelease

log "准备并校验 APK"
APK_SRC="$ROOT/手机端/native/android/app/build/outputs/apk/release/app-release.apk"
[ -f "$APK_SRC" ] || { echo "未找到构建产物: ${APK_SRC}" >&2; exit 1; }
mkdir -p "$ROOT/dist"
APK="$ROOT/dist/YouDays-${VERSION}.apk"
cp "$APK_SRC" "$APK"
sh "$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --verbose "$APK"

log "发布 Gitee Release"
API="https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}"
NAME="优日 ${VERSION}"
PREV_TAG="$(git tag --sort=-v:refname 2>/dev/null | awk -v t="$TAG" 'found { print; exit } $0 == t { found = 1 }' || true)"
if [ -n "$PREV_TAG" ]; then
  BODY="**Full Changelog**: ${GH_REPO_URL}/compare/${PREV_TAG}...${TAG}"
else
  BODY="**Full Changelog**: ${GH_REPO_URL}/releases/tag/${TAG}"
fi
SHA="$(git rev-parse HEAD 2>/dev/null || echo HEAD)"

CODE="$(curl -sS -o "$WORK/rel.json" -w '%{http_code}' -G \
  --data-urlencode "access_token=${YOUDI_GITEE_TOKEN}" \
  "${API}/releases/tags/${TAG}" || true)"
REL_ID=""
if [ "$CODE" = "200" ]; then
  REL_ID="$(node -e 'try { const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.id) process.stdout.write(String(r.id)); } catch (e) {}' "$WORK/rel.json")"
fi

if [ -n "$REL_ID" ]; then
  echo "更新已有 Release: ${TAG}"
  CODE="$(curl -sS -o "$WORK/resp.json" -w '%{http_code}' -X PATCH "${API}/releases/${REL_ID}" \
    --form-string "access_token=${YOUDI_GITEE_TOKEN}" \
    --form-string "tag_name=${TAG}" \
    --form-string "name=${NAME}" \
    --form-string "body=${BODY}" \
    --form-string "prerelease=false" || true)"
  if [ "$CODE" != "200" ]; then
    echo "更新 Gitee Release 失败（HTTP ${CODE}）：$(cat "$WORK/resp.json")" >&2
    exit 1
  fi
else
  echo "创建 Release: ${TAG}"
  CODE="$(curl -sS -o "$WORK/rel.json" -w '%{http_code}' -X POST "${API}/releases" \
    --form-string "access_token=${YOUDI_GITEE_TOKEN}" \
    --form-string "tag_name=${TAG}" \
    --form-string "name=${NAME}" \
    --form-string "body=${BODY}" \
    --form-string "prerelease=false" \
    --form-string "target_commitish=${SHA}" || true)"
  if [ "$CODE" != "201" ] && [ "$CODE" != "200" ]; then
    echo "创建 Gitee Release 失败（HTTP ${CODE}）：$(cat "$WORK/rel.json")" >&2
    exit 1
  fi
  REL_ID="$(node -e 'try { const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.id) process.stdout.write(String(r.id)); } catch (e) {}' "$WORK/rel.json")"
fi
[ -n "$REL_ID" ] || { echo "Gitee Release 没有返回 id" >&2; exit 1; }

CODE="$(curl -sS -o "$WORK/files.json" -w '%{http_code}' -G \
  --data-urlencode "access_token=${YOUDI_GITEE_TOKEN}" \
  "${API}/releases/${REL_ID}/attach_files?per_page=100" || true)"
if [ "$CODE" != "200" ]; then
  echo "[]" > "$WORK/files.json"
fi

ASSET="$(basename "$APK")"
ATTACH_ID="$(node -e '
try {
  const list = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const hit = Array.isArray(list) ? list.find(x => x.name === process.argv[2]) : null;
  if (hit && hit.id) process.stdout.write(String(hit.id));
} catch (e) {}
' "$WORK/files.json" "$ASSET")"

if [ -n "$ATTACH_ID" ]; then
  echo "删除已有附件: ${ASSET}"
  CODE="$(curl -sS -o "$WORK/del.json" -w '%{http_code}' -X DELETE \
    "${API}/releases/${REL_ID}/attach_files/${ATTACH_ID}" \
    --data-urlencode "access_token=${YOUDI_GITEE_TOKEN}" || true)"
  if [ "$CODE" != "200" ] && [ "$CODE" != "204" ] && [ "$CODE" != "404" ]; then
    echo "删除 Gitee 附件失败（HTTP ${CODE}）：$(cat "$WORK/del.json")" >&2
    exit 1
  fi
  sleep 1
fi

echo "上传附件: ${ASSET}"
CODE="$(curl -sS -o "$WORK/upload.json" -w '%{http_code}' -X POST \
  "${API}/releases/${REL_ID}/attach_files" \
  --form-string "access_token=${YOUDI_GITEE_TOKEN}" \
  -F "file=@${APK}" || true)"
if [ "$CODE" != "201" ] && [ "$CODE" != "200" ]; then
  echo "上传 Gitee 附件失败（HTTP ${CODE}）：$(cat "$WORK/upload.json")" >&2
  exit 1
fi

echo "已发布 Gitee Release ${TAG}：${ASSET}"
