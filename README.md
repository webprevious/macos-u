# 小果Mac启动盘（纯小白一键制作工具）

专为纯小白设计的 macOS 系统启动 U 盘 / 移动硬盘制作工具，3 步完成「选系统 → 选盘 → 高速下载并制作」。

## 核心特性

- **全平台支持**：
  - **Windows**：原生兼容 **Windows 7 / 8 / 8.1 / 10 / 11**（基于 Electron 22，免装 WebView2 / .NET 运行库，双击即开）。
  - **macOS**：支持 Intel（x64）与 Apple Silicon M1/M2/M3/M4（arm64），打包输出 `.dmg` 与 `.pkg` 安装包。
- **贴心避开 C 盘**：
  - Windows 安装向导 `.exe` 自动优先选择 `D / E / F / G` 固定磁盘安装（避免占满 C 盘）。
  - 下载的 macOS 系统镜像包默认自动优先存放到 `D / E / F / G` 盘（剩余空间优先 ≥25GB）。
- **内置高速下载引擎**：
  - 内置 `aria2c` 多线程高速下载引擎（支持断点续传、暂停继续、4/8/16 线程可调），并自带纯 Node 多线程分段下载兜底。
  - 同时支持**导入本地已下载好的 `.dmg` / `.img` / `.iso` 镜像**。
- **同时识别 U 盘与移动硬盘 + 三重防误删保护**：
  - 自动识别 **U 盘** 和 **外置 USB 移动硬盘 / 固态硬盘盒**，并清晰展示类型、容量、现有盘符/卷标。
  - 前后端双重强制隐藏并锁定电脑内置系统盘（C 盘 / Macintosh HD），绝不误写系统盘。
  - 写入前弹出醒目红字清空确认弹窗，必须勾选确认（移动硬盘额外增加 3 秒冷静倒计时防误点）。
- **零额外临时空间流式写盘**：
  - 内置 Apple UDIF（`koly` + `zlib`/`bzip2`/`ADC`/`raw`）流式解包写入引擎，直接边解压边写入物理磁盘，无需额外腾出 20GB 硬盘空间解压临时文件，写完后自动校验 GPT/MBR 启动区。
- **内置 16 个 macOS 版本 + 支持在线 JSON 更新**：
  - 内置 OS X 10.7.5 ～ macOS 27.3.1 共 16 个版本，自带「按 Mac 年份一键推荐」与微信支持提示。
  - 可在软件右上角「设置与更新」填写远程 JSON 链接随时更新系统清单。

## 本机开发与打包

```bash
# 1. 安装依赖
npm install

# 2. 运行自动化单测
npm test

# 3. 本地启动调试
npm start

# 4. 打包 Windows 安装包 (.exe) 与绿色免安装版 (.exe)
npm run build:win

# 5. 在 Mac 电脑上打包 macOS (.dmg 与 .pkg)
npm run build:mac-arm64   # Apple Silicon (M1-M4)
npm run build:mac-x64     # Intel Mac
```

## 云端自动构建 macOS `.dmg` 与 `.pkg`

在 Windows 上无法直接调用苹果系统的 `hdiutil` / `pkgbuild`，项目已内置 `.github/workflows/release.yml`：
1. 将本项目推送到你的 GitHub 仓库（`.gitignore` 已自动忽略 `info.txt`、`downloads/` 等敏感/大文件）。
2. 在 GitHub 仓库页面点击 **Actions → Build Windows & macOS Installers → Run workflow**（或推送 `v1.0.0` 标签）。
3. 等待约 3～5 分钟，即可在 **Artifacts** 里直接下载：
   - Windows `Win7-11` 安装版 `.exe` & 绿色免安装版 `.exe`
   - macOS `arm64`（M 芯片）`.dmg` & `.pkg`
   - macOS `x64`（Intel 芯片）`.dmg` & `.pkg`
