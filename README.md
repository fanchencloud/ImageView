# ImageView

一个快速、轻量的跨平台图片查看器，功能上受 Honeyview 启发而独立实现。使用 **Tauri 2 + Rust + TypeScript** 构建：Rust 后端负责解码/缩放/EXIF，WebView 前端负责 Canvas 渲染与交互。

主要目标：在 **Ubuntu（GNOME / Wayland）** 上提供便捷、顺手的看图体验，同时支持 Windows。

> 说明：Honeyview 是 Bandisoft 的闭源软件。本项目仅做功能级复刻（交互习惯、快捷键），不包含也不使用其任何代码、图标或资源。

## 功能特性

- **浏览**：实际大小 / 适应窗口 / 适应宽度 / 双页（左→右、右→左）五种模式；按 EXIF Orientation 自动校正方向
- **缩放**：滚轮以光标为锚点缩放、拖拽平移、Ctrl+K 锁定缩放；大图渐进加载（预览 4096px → 需要时升级 8192px 高清）
- **文件夹导航**：自然排序（img2.png 排在 img10.png 前），`[` / `]` 在含图片的兄弟文件夹间切换，支持按名称/日期/大小/类型排序
- **GIF 动画**：逐帧播放，帧率自适应，内存预算 400MB
- **EXIF 面板**（Tab）：相机厂商/型号、镜头、曝光时间、光圈、焦距、等效焦距、ISO、GPS 等
- **图像处理**：旋转、水平/垂直翻转、反相、Gamma 调节
- **幻灯片**：Ctrl+0~9 设定间隔秒数，支持循环与随机
- **文件操作**：删除到回收站、设为壁纸、复制图像到剪贴板（Linux）
- **其他**：Honeyview 风格快捷键、拖放打开、单实例（文件管理器双击文件会送到已有窗口）、深色界面、沉浸式模式（`）、工具栏悬停显示/一直显示（设置可换）、窗口位置记忆；新启动显示空状态提示，不自动恢复上次文件夹

## 快捷键

| 按键 | 功能 |
|---|---|
| `←` / `→` | 上一张 / 下一张 |
| `Home` / `End` | 第一张 / 最后一张 |
| `Ctrl+PgUp` / `Ctrl+PgDn` | 向前 / 向后 10 张 |
| `Ctrl+Alt+PgUp` / `Ctrl+Alt+PgDn` | 随机跳转 |
| `[` / `]` | 上一个 / 下一个文件夹 |
| `+` / `-` | 放大 / 缩小（20% 步进） |
| `Ctrl++` / `Ctrl+-` | 放大 / 缩小（1% 步进） |
| `*` | 实际大小（100%） |
| 滚轮 | 以光标为中心缩放（可在设置中改为翻页） |
| `0` / `9` / `8` | 实际大小 / 适应窗口 / 适应宽度 |
| `7` / `6` | 双页（左→右）/ 双页（右→左） |
| `Z` | 拉伸小图像开关 |
| `Alt+←` / `Alt+→` | 逆时针 / 顺时针旋转 90° |
| `Alt+↑` / `Alt+↓` | 旋转 0° / 180° |
| `Ctrl+M` / `Ctrl+F` | 水平 / 垂直翻转 |
| `Ctrl+I` | 反相 |
| `Ctrl+G` | Gamma 调节 |
| `Ctrl+K` | 锁定缩放 |
| `Tab` | 显示 / 隐藏 EXIF 面板 |
| `` ` `` | 切换沉浸式模式（隐藏标题栏 / 工具栏 / 状态栏） |
| `Ctrl+C` / `Ctrl+Shift+C` | 复制图像 / 复制 EXIF 文本 |
| `Delete` | 删除到回收站 |
| `Ctrl+0`~`Ctrl+9` | 幻灯片间隔（秒），Ctrl+0 停止 |
| `Alt+Enter` | 全屏 |
| `F1` / `F5` / `F2` | 帮助 / 设置 / 打开图片 |
| `F` | 打开文件夹 |
| `X` | 退出 |
| `Esc` | 逐层关闭菜单/弹窗/面板/全屏 |

鼠标：单击图片两侧 20% 区域翻页；双击最大化/还原；右键菜单集成全部功能。

## 在 Ubuntu 上构建（以 24.04 为例）

### 1. 系统依赖

```bash
sudo apt update
sudo apt install -y build-essential curl wget file \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev \
  libssl-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev
```

### 2. Rust 与 Node.js

```bash
# Rust（stable）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# Node.js 20+（Debian/Ubuntu 官方源版本较旧时可用 NodeSource）
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
```

### 3. 构建与运行

```bash
npm install
npm run tauri dev      # 开发模式（热更新）
npm run tauri build    # 发布构建
```

构建产物（.deb）位于：

```
src-tauri/target/release/bundle/deb/imageview_0.1.0_amd64.deb
```

安装：

```bash
sudo apt install ./src-tauri/target/release/bundle/deb/imageview_0.1.0_amd64.deb
```

### 4. 可选：剪贴板复制图像

「复制图像」功能在 Linux 上通过 `wl-copy`（Wayland）或 `xclip`（X11）实现：

```bash
sudo apt install -y wl-clipboard    # Wayland（GNOME 默认）
# 或 sudo apt install -y xclip      # X11
```

未安装时应用会提示，不会崩溃。

### 5. 可选：文件关联

安装 .deb 后已带桌面启动器。若希望图片文件的「打开方式」中出现 ImageView，可执行：

```bash
# 先确认实际的 desktop 文件名
ls /usr/share/applications | grep -i image

# 写入 MimeType（文件名以上一步结果为准）
sudo sed -i '/^\[Desktop Entry\]/a MimeType=image/jpeg;image/png;image/gif;image/webp;image/bmp;image/tiff;image/x-icon;image/vnd.microsoft.icon;' \
  /usr/share/applications/imageview.desktop
sudo update-desktop-database

# 设为默认图片查看器（可选）
xdg-mime default imageview.desktop image/png image/jpeg
```

应用支持单实例与命令行参数：`imageview /路径/到/图片或文件夹` 会把路径发送给已运行的窗口。

### 6. 壁纸（Wayland）

「设为壁纸」在 Linux 上通过 GNOME 的 `gsettings`（`org.gnome.desktop.background` 的 `picture-uri` / `picture-uri-dark`）实现，在 GNOME on Wayland 下可正常工作。其他桌面环境（KDE、Xfce 等）暂不支持。

## 在 Windows 上开发

需要：

- Rust（MSVC 工具链）：[rustup](https://rustup.rs/)
- Node.js 20+
- Visual Studio Build Tools（勾选「使用 C++ 的桌面开发」）
- WebView2 Runtime（Windows 10/11 一般已预装）

```bash
npm install
npm run tauri dev
```

注意：`bundle.targets` 当前为 `["deb"]`（面向 Ubuntu 分发），在 Windows 上直接 `npm run tauri build` 会在打包阶段失败。Windows 上只构建免安装可执行文件用 `--no-bundle`（Windows 平台的 `--bundles` 仅接受 msi/nsis）：

```bash
npm run tauri build -- --no-bundle
# 产物：src-tauri/target/release/imageview.exe（双击即可运行，依赖已装的 WebView2 Runtime）
```

Windows 已知限制：「复制图像」暂回退为复制文件路径到剪贴板。

### 故障排除：窗口全白（Windows）

若窗口打开后一片空白，通常是 WebView2 渲染相关问题。本项目已内置两项针对性修复，请勿轻易移除：

1. **`patches-wry/`（wry 0.58.2 本地补丁，经 `[patch.crates-io]` 生效）**：上游 wry 在注入初始化脚本时会同步等待 `AddScriptToExecuteOnDocumentCreated` 的完成回调；在部分系统上该回调不会到达，导致窗口创建线程永久阻塞。补丁改为非阻塞注册（脚本注册与导航经同一有序通道，无竞态）。
2. **`--no-sandbox`（见 `src-tauri/src/main.rs`）**：在 Windows 11 Insider build 26300 + WebView2 Runtime 158 组合下，Chromium 沙箱渲染进程无法生成，导致页面无渲染。此 flag 使渲染进程恢复正常，代价是浏览器纵深防御略有降低。

在稳定版 Windows / 其他系统上若确认无需，可分别还原为 crates.io 官方 wry、移除 `--no-sandbox`；升级依赖前请先在本机验证窗口能正常渲染。

## 已知限制（MVP）

- Windows 复制图像到剪贴板回退为复制路径文本
- 暂不支持 AVIF / HEIC / RAW 格式
- 多页 TIFF 仅加载第一页（无页面选择对话框）
- 壁纸设置仅支持 GNOME（Linux）与 Windows
- 压缩包内看图暂不支持

## 项目结构

```
├── index.html            # 页面骨架（标题栏/工具栏/画布/面板/弹窗）
├── src/
│   ├── main.ts           # 入口
│   ├── app.ts            # 应用逻辑（打开/导航/缓存/幻灯片/文件操作）
│   ├── viewer.ts         # Canvas 渲染（浏览模式/缩放/旋转/翻页特效/GIF）
│   ├── ui.ts             # 工具栏/状态栏/右键菜单/设置/EXIF 面板
│   ├── keys.ts           # 快捷键
│   ├── settings.ts       # 设置读写（Rust 持久化）
│   └── types.ts          # 类型定义
├── src-tauri/
│   ├── src/
│   │   ├── lib.rs        # Tauri 装配、单实例、命令注册
│   │   ├── image_loader.rs # 解码/缩放/EXIF/GIF（二进制 IPC）
│   │   ├── folder.rs     # 文件夹扫描与自然排序
│   │   ├── file_ops.rs   # 回收站/剪贴板/壁纸
│   │   └── settings.rs   # 设置持久化
│   ├── tauri.conf.json
│   └── capabilities/     # 权限声明
└── scripts/gen-icon.js   # 纯 Node 生成应用图标
```

## 许可

本项目代码可自由使用；图标为程序生成的原创素材。与 Bandisoft / Honeyview 无关联。