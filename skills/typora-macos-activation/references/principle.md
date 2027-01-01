# Typora macOS 离线激活原理与逆向笔记

本文件记录流程背后的原理、关键地址/字符串的定位方式，以及 Typora 版本变化时的排查方法。

## 1. 为什么 Yporaject 不适用

Yporaject / NodeInject 面向 Windows/Linux 的 Electron 版 Typora：

- 解包 `resources/node_modules.asar`
- 修改 `node/raven/index.js`，注入 `hook.js`
- Hook `crypto.publicDecrypt` 和 `electron-fetch`，伪造激活接口响应

macOS 版 Typora 是原生 Cocoa + WKWebView 应用：

```text
Typora.app/Contents/
├── MacOS/Typora                 # 原生 Mach-O universal binary (x86_64 + arm64)
├── Frameworks/Sparkle.framework
└── Resources/TypeMark/
    ├── appsrc/                  # 主进程 JS
    ├── page-dist/               # 许可证页等前端
    └── lib/
```

没有 Electron，也没有 `node_modules.asar`。所以改成直接修改原生二进制里的验证公钥。

## 2. 激活验证机制

### 2.1 Machine Code

`LicenseIndex.*.js` 的离线激活页面调用 `window.Setting.invokeWithCallback("license.machineCode")`，原生 `-[LicenseManager offlineActivationMachineCode]` 生成：

```text
Machine Code = base64(JSON{ v, i, l })
```

本机实测（Typora 1.14.18）：

```json
{"v":"macOS|1.14.18","i":"xSwiMT4AlU","l":"MacMini | gqt | macOS"}
```

各字段来源（反汇编）：

- `v`：`macOS|` + `CFBundleShortVersionString`
- `i`：`-[LicenseManager fingerPrintNew]`
  - `rawMachineId` = IOKit `IOPlatformExpertDevice` 的 `IOPlatformUUID`
  - `raw = SHA256(UUID)`，Base64 后取前 10 个字符
  - 把 `/`、`=`、`+`、`-` 替换成 `a`
  - 结果同时用作许可记录文件名：`~/Library/Application Support/abnerworks.Typora/.<i>`
- `l`：`-[LicenseManager deviceLabel]`
  - `[NSHost currentHost].localizedName + " | " + NSUserName() + " | macOS"`

旧版 fingerprint（`-[LicenseManager fingerPrintOld]`）是固定字符串 `47DEQpj8HB`，用于兼容迁移。

### 2.2 Activation Token

格式：

```text
+base64(JSON)|base64(signature)#
```

前端处理（`LicenseIndex.*.js`）：

1. 检查以 `+` 开头、`#` 结尾，去掉首尾；
2. 按 `|` 分成 base64 JSON 和 signature；
3. `JSON.parse(window.atob(base64JSON))`，把 signature 塞进 `sig` 字段；
4. 重新 `JSON.stringify` 后调用原生 `offlineActivation`。

`window.atob()` 返回的是 Latin1 字符串。如果字段值里有非 ASCII 字符（例如中文主机名），UTF-8 多字节会被按 Latin1 拆成乱码。**签名必须基于 atob 后的乱码值**，否则原生验签不通过。脚本中已用 `Buffer.from(base64, 'base64').toString('latin1')` 复现这一步。

原生 `offlineActivation:` 调用 `writeLicenseInfo:with:from:`，再调用 `-[LicenseManager verifySig:]`：

1. 取 JSON 所有 key，按字母排序；
2. 跳过 `sig`、`oldSig`、`oldFinger`；
3. 其余 key 按排序后的顺序取值、转字符串、拼接；
4. 调用 `+[Crypto verify:with:]`：RSA-2048、SHA-256、PKCS#1 v1.5。

验证成功后，许可证字典用与机器相关的 AES 密钥加密写入：
`~/Library/Application Support/abnerworks.Typora/.<fingerprint>`。

### 2.3 内置公钥

二进制里内置了一个 SPKI PEM 公钥：

- 长度 450 字节（含 BEGIN/END 行，无尾随换行）
- 在 universal binary 的 x86_64、arm64 两个切片各出现一次，共 2 处
- 用 `strings` 或 `otool` 都能看到，验证逻辑在 `+[Crypto verify:with:]` 中通过 `SecItemImport` 导入

替换为自己的 RSA 公钥后，Typora 就会认可自己私钥签出的 Token。

### 2.4 续期服务器重定向

启动后 Typora 会调用 `-[LicenseManager renew]`，请求 `https://store.typora.io/api/client/renew`（国内版为 `https://dian.typora.com.cn`）：

- 若请求成功并返回 `success`，会用返回数据再次 `writeLicenseInfo:with:from:` → `verifySig:`
- 返回数据是官方私钥签的，用我们替换后的公钥验签会失败 → 调用 `unfillLicense` 取消激活
- 若请求失败，只增加失败计数，不会取消激活

所以把两个域名都换成 `https://127.0.0.1`（用 `\0` 补到原长度），让续期永远连不上。

## 3. 定位方法与命令

在二进制里搜字符串：

```bash
BIN=/Applications/Typora.app/Contents/MacOS/Typora

strings -a "$BIN" | grep -iE 'api/client|license|renew|BEGIN PUBLIC KEY|store\.typora'

# 按字节搜索公钥 / 域名的出现次数
python3 - <<'PY'
from pathlib import Path
d = Path('/Applications/Typora.app/Contents/MacOS/Typora').read_bytes()
for s in [b'-----BEGIN PUBLIC KEY-----', b'https://store.typora.io', b'https://dian.typora.com.cn']:
    print(s, d.count(s))
PY
```

查看导出/私有符号与反汇编（两个架构分别看）：

```bash
nm -arch arm64 "$BIN" | grep -iE 'LicenseManager|Crypto'

# 把 arm64 slice 抽出来方便反汇编
lipo -thin arm64 "$BIN" -output /tmp/Typora.arm64
otool -arch arm64 -tV "$BIN" | grep -A120 -F -- '-[LicenseManager verifySig:]:'
otool -arch arm64 -tV "$BIN" | grep -A90  -F -- '-[LicenseManager offlineActivationMachineCode]:'
```

关键符号：

- `+[LicenseManager rawMachineId]`：读取 `IOPlatformUUID`
- `-[LicenseManager fingerPrintNew]`：`+[Crypto hash:]` + 字符替换
- `-[LicenseManager deviceLabel]`：主机名 + 用户名
- `-[LicenseManager offlineActivationMachineCode]`：拼 Machine Code JSON（key 为 `v`、`i`、`l`）
- `-[LicenseManager verifySig:]`：排序拼接字段并验签
- `+[Crypto verify:with:]`：`SecItemImport` + `SecVerifyTransformCreate`（SHA-256）
- `-[LicenseManager renew]`：续期与失败处理

前端 Token 格式可在下面文件里搜 `offlineActivation`、`machineCode`：

```text
/Applications/Typora.app/Contents/Resources/TypeMark/page-dist/static/js/LicenseIndex.*.js
```

## 4. Typora 版本更新后的排查

1. 先运行 `node scripts/typora-activate.js check`。
2. 如果提示找不到官方公钥：
   - 用 `strings` 搜 `BEGIN PUBLIC KEY`，确认是否仍有 450 字节公钥、出现了几次；
   - 如果官方换了公钥，把新公钥更新到脚本顶部的 `KNOWN_ORIGINAL_PUBKEY`，或让脚本使用二进制里唯一重复出现的 PEM 块；
   - 如果公钥长度变了（例如 4096 位），无法原地等长替换，需要更复杂的 patch（扩大 segment / 修改 load command），应重新评估。
3. 如果续期域名变了：
   - `strings "$BIN" | grep -E '^https://'` 找新的 license/store 域名；
   - 在脚本的 `ORIGINAL_DOMAINS` 里补充；
   - 如果找不到原域名出现，脚本会给出警告，说明该版本可能改动了续期地址。
4. 如果 `verifySig:` 的参数算法变了，需要重新按反汇编核对：字段跳过列表、排序方式、哈希算法、padding。
5. 如果离线激活页面显示的 Machine Code 与脚本计算的不一致，直接用页面上的 Machine Code 生成 Token：
   ```bash
   node scripts/typora-activate.js token --machine-code '<页面上的 Machine Code>'
   ```

## 5. 修改二进制与签名注意事项

- 所有替换必须是**等长字节替换**：公钥保持 450 字节；域名用 `\0` 填充到原长度。这样不会改变 Mach-O 偏移和 segment 布局。
- 修改后原 Developer ID 签名失效，必须重新签名：
  ```bash
  codesign --force --deep -s - /Applications/Typora.app
  ```
- 清除 quarantine，避免 Gatekeeper 拦截：
  ```bash
  xattr -cr /Applications/Typora.app
  ```
- 修改前必须先退出 Typora；备份完整 app 到 `~/.typora-macos-activation/backups/`。
- 升级 Typora 会覆盖修改，需要重新 `apply`。

## 6. 手动在界面中激活

菜单路径（中文界面）：

```text
Typora → 我的许可证… → 输入序列号 → 离线激活
```

英文界面：

```text
Typora → My License… → Enter Serial Number → Offline Activation
```

将 `Activation Token` 粘贴到输入框，点击「激活 / Activate」。成功时显示「Typora 已激活」。

## 7. 回滚

`restore` 子命令会：

1. 把当前 patch 过的 `Typora.app` 移动到 `~/.typora-macos-activation/backups/patched-<timestamp>.app`；
2. 把最近一次 `Typora-<version>-<timestamp>.app` 备份复制回 `/Applications/Typora.app`；
3. 清除 quarantine；
4. 把 `~/Library/Application Support/abnerworks.Typora/.<fingerprint>` 和 `.47DEQpj8HB` 移到 `~/.typora-macos-activation/license-backup-<timestamp>/`，让官方版回到未激活/试用状态。
