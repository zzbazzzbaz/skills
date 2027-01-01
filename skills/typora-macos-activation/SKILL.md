---
name: typora-macos-activation
description: macOS 原生版 Typora 的离线激活与维护流程：替换内置 RSA 公钥、重定向续期服务器、生成离线 Activation Token 并 ad-hoc 重签。只要用户提到在 Mac 上激活 Typora、Typora 未激活或试用到期、激活后掉激活、重装/升级 Typora 后重新激活、Yporaject / NodeInject 在 macOS 上无法使用、或要恢复官方版 Typora，就应使用本技能。仅适用于 macOS 原生 Typora；Windows/Linux 的 Electron 版不适用。
---

# Typora macOS 离线激活

把 Typora macOS 的激活验证变成「用自己的私钥签离线 Token」：替换二进制里内置的 RSA 公钥，重定向续期服务器，ad-hoc 重签，然后在 Typora 的离线激活界面粘贴 Token。原理与逆向细节见 [references/principle.md](references/principle.md)。

> 仅用于本机个人学习/使用；请优先支持正版。脚本只修改本机 `/Applications/Typora.app`，不联网、不收集信息。

## 前提

- macOS，已安装 Typora（默认 `/Applications/Typora.app`，可用 `--app` 指定）。
- 已安装 Node.js（只用内置模块，无需 npm install）。
- 执行 `apply` 前先退出 Typora，避免修改正在运行的二进制。
- 激活状态和备份保存在 `~/.typora-macos-activation/`。
- 下文命令中的 `scripts/typora-activate.js` 均相对于本技能目录。

## 标准流程

### 1. 查看当前状态

```bash
node scripts/typora-activate.js check
```

确认 Typora 版本、二进制里公钥/域名状态、计算出的 Machine Code 以及许可记录文件。

### 2. 打补丁并生成 Token

先退出 Typora，再运行：

```bash
node scripts/typora-activate.js apply
```

可选参数：

- `--app <path>`：指定 `Typora.app` 路径。
- `--email <email>`：写入许可证的邮箱，默认 `<当前用户名>@example.com`。
- `--machine-code <base64>`：使用界面上显示的 Machine Code 生成 Token，不自动计算。
- `--dry-run`：只打印将要修改的内容，不写文件。
- `--kill`：允许脚本先结束正在运行的 Typora（默认遇到运行中会拒绝执行）。

脚本会按顺序完成：

1. 备份当前 `Typora.app` 到 `~/.typora-macos-activation/backups/`。
2. 复用或生成 2048 位 RSA 密钥（`~/.typora-macos-activation/private.pem`）。
3. 替换主二进制中的官方公钥（x86_64 与 arm64 两个切片各一处）。
4. 把 `https://store.typora.io`、`https://dian.typora.com.cn` 原地替换为 `https://127.0.0.1`（`\0` 补齐，长度不变）。
5. 执行 `codesign --force --deep -s -` 并清除 quarantine 属性。
6. 计算本机 Machine Code，生成 Activation Token，保存并复制到剪贴板。

### 3. 在 Typora 里完成激活

1. 打开 Typora。
2. 菜单：`Typora` → `我的许可证…`（英文界面：`Typora` / `Help` → `My License…`）。
3. 点击 `输入序列号`（Enter Serial Number）。
4. 点击 `离线激活`（Offline Activation）。
5. 把剪贴板里的 Token 粘贴到 `Activation Token` 输入框。
6. 点击 `激活`。

看到「Typora 已激活」即完成。许可记录会写入 `~/Library/Application Support/abnerworks.Typora/.<fingerprint>`。

如果界面显示的 Machine Code 和脚本输出的不一致，复制界面上的 Machine Code，运行下面的命令重新生成 Token 后再粘贴：

```bash
node scripts/typora-activate.js token --machine-code '<界面上的 Machine Code>'
```

## 其他命令

```bash
# 仅根据指定 Machine Code 重新生成 Token（复用已保存的私钥）
node scripts/typora-activate.js token --machine-code '<base64>'

# 回滚到备份的官方 Typora.app，并移走当前许可证记录
node scripts/typora-activate.js restore

# 回滚时指定路径
node scripts/typora-activate.js restore --app /Applications/Typora.app
```

## 验证激活成功

- Typora 许可证窗口显示「Typora 已激活」。
- 重新打开 Typora 后仍显示已激活。
- 检查许可文件已更新：

```bash
ls -la ~/Library/Application\ Support/abnerworks.Typora/
```

## 注意事项

- **不要更新 Typora**：更新会覆盖修改后的二进制并恢复官方公钥，需要重新执行 `apply`。
- 重新执行 `apply` 时如果二进制已经是本工具 patch 过的状态，脚本会跳过修改，仅重新生成 Token。
- 如果二进制已被其他工具修改、找不到官方公钥，脚本会报错退出；先用 `restore` 恢复备份，或重新安装官方 Typora。
- 如果修改后系统提示应用损坏或无法打开，先确认已退出 Typora 并执行：
  ```bash
  codesign --force --deep -s - /Applications/Typora.app
  xattr -cr /Applications/Typora.app
  ```
- `restore` 会把当前 patch 过的应用移入 `~/.typora-macos-activation/backups/`，不会直接删除。

## 故障排查

| 现象 | 处理 |
|---|---|
| `apply` 报找不到官方公钥 | 版本可能改了公钥或打包方式。按 [references/principle.md](references/principle.md) 的「重新定位公钥与域名」检查二进制，必要时先用 `restore` 回滚 |
| 粘贴 Token 提示 Invalid Activation Token | 先用 `check` 对比脚本输出的 Machine Code 与 Typora 界面显示的是否一致；不一致时用 `token --machine-code` 重新生成 |
| 激活后重启掉激活 | 检查二进制里两个续期域名是否都已替换为 `127.0.0.1`，或官方服务器是否不在已知域名列表里 |
| 无法打开 Typora | 通常是签名或隔离属性问题：重新 `codesign --force --deep -s - /Applications/Typora.app` 和 `xattr -cr /Applications/Typora.app` |
| 想换邮箱 | `apply --email new@example.com` 重新生成 Token 并再次激活 |
