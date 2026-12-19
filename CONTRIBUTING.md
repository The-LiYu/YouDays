# 参与贡献

欢迎提交 Issue 和 Pull Request。

## 开发环境

- 浏览器预览与回归测试需要 Node.js 和无头 Edge。
- 构建 Android APK 需要 JDK 21、Android SDK 36（Capacitor 8）。
- 前端无打包步骤，直接修改 `手机端/native/www/` 下的 HTML / CSS / JS。
- Python 依赖按需用 `uv` 管理，不写入系统 Python。

## 本地验证

在仓库根目录执行：

```powershell
# 界面回归并刷新 预览/*.png
node 开发/preview.mjs

# 同步回归
node 开发/sync-test.mjs
node 开发/sync-server-test.mjs
node 开发/sync-admin-test.mjs

# 构建 APK
cd 手机端/native
powershell -ExecutionPolicy Bypass -File .\build-apk.ps1
```

改动界面后请至少运行一次 `node 开发/preview.mjs`；改动同步逻辑后请运行对应同步测试。

## 提交与发布

- 提交信息遵循 Conventional Commits：`<type>(<scope>): <subject>`。
- 发版前同步更新版本号、README、使用说明与 APK 文件名。
- 版本通过 git tag 标识（`v<version>`）；推送 tag 后 GitHub Actions 会自动构建签名版 APK 并发布到 Releases。
- 发布签名使用仓库 Secrets：`YOUDI_KEYSTORE_BASE64`、`YOUDI_KEYSTORE_PASSWORD`、`YOUDI_KEY_ALIAS`、`YOUDI_KEY_PASSWORD`；keystore 文件不要提交到仓库。

## 持续集成

推送到 `main` 和提交 PR 时，GitHub Actions 会运行 `开发/test-core.mjs` 以及三个同步回归脚本（WebDAV、自建服务器、网页后台）；CodeQL 会检查 JavaScript 与 Python，Dependabot 每周检查 npm / Gradle / Actions 依赖。
