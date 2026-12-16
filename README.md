# Glass AVC

在手机上操作 Mac，给 Codex 贴一张截图，或用手机麦克风在 Mac App 里听写。

这是基于 [Glass v0.20.0](https://github.com/Ntarasiuk/glass/tree/v0.20.0) 的社区版本，重点是 Android 手机连接 Mac 的体验。AVC 24 保留原版 host，改动集中在网页客户端。仓库包含源码、可选的 Opus 语音服务、[中文操作手册](avc/docs/Glass操作手册/index.html)和回归测试。

## 手机上怎么用

- **发截图或相册照片**。选一张图片，点「分享 → Glass」。看到 **On Mac clipboard** 后，点 Mac 输入框，再点蓝色 **Paste**。只触发一次 ⌘V，发送前可以检查附件。上限 8 MiB，分享单图会替换 Mac 剪贴板内容。传多个文件或保存原图用 **↑ Send files**。
- **移动光标**。开 Trackpad 后，手指可以离开屏幕再继续滑动。用两指缩放远程画面。
- **打字**。Keyboard 默认关闭，点亮后允许输入框唤起系统键盘。用 **Write, then send** 可以先在手机上修改草稿。Gboard 的 Floating 由键盘自身设置。
- **听写**。默认尝试自动开麦，首次使用要允许麦克风权限。蓝色表示已接通，点一下可以关麦。音量指示可选。担心回声时可以关掉 Glass 的扬声器。
- **移动网络**。Low data 可以缩小传输画面，网络恢复后再提高分辨率。

<img src="avc/docs/Glass操作手册/img/share-paste.png" width="360" alt="一加相册分享单图后点 Glass 的蓝色 Paste 按钮">

## Mac 上安装网页

需要已经配置好的 [Glass 0.20.0](https://github.com/Ntarasiuk/glass/releases/tag/v0.20.0) 和 Git。适用于 macOS 默认安装目录。请用完整的 Git clone，安装脚本会读取上游基准 commit 核对版本和文件内容。其他版本的 host 需要先适配。

```bash
git clone https://github.com/feihaitun/glass-avc.git
cd glass-avc
bash avc/scripts/glass-web.sh check
bash avc/scripts/glass-web.sh install --dry-run
bash avc/scripts/glass-web.sh install
bash avc/scripts/glass-web.sh check
```

安装前先备份 `~/.glass/share/glass/web`。脚本会跳过已更新的文件，遇到无法识别的修改会报告 FAIL。安装后刷新手机上的 Glass。Android 分享菜单需要已安装的 Glass 网页应用。用浏览器打开仓库里的 `avc/docs/Glass操作手册/index.html` 可以离线看图解。

## 可选的 Opus 语音服务

原有语音通道可以单独使用。低带宽语音需要 Apple Silicon Mac、Glass 麦克风驱动、Node.js 22 或更高版本、clang 和 Homebrew 的 opus。脚本默认使用 Tailscale 本机域名的 HTTPS 8080 站点。自定义站点可设置 `AVC_GLASS_VOICE_ORIGIN`，值为完整的 HTTPS origin。

```bash
bash avc/scripts/glass-voice.sh install --dry-run
bash avc/scripts/glass-voice.sh install
bash avc/scripts/glass-voice.sh check
```

安装会配置当前用户的 LaunchAgent，并将本机端口 49371 加入 Glass 的转发列表。刷新后在 **More → Stats** 查看语音模式。卸载用 `bash avc/scripts/glass-voice.sh uninstall`。恢复原版网页时，用安装前的备份还原整个 web 目录。

## 运行测试

Node.js 22 或更新版本可跑离线测试。第二条命令需要本机已安装 Glass 和 Chrome。第三条会单独启动临时语音测试服务，需要 clang 和 opus。

```bash
node --test avc/tests/*.mjs
bash avc/scripts/glass-verify.sh --web "$PWD/web" --only clear-feedback,paste-from-device,share-picture
bash avc/scripts/glass-verify.sh --web "$PWD/web" --only voice-uplink
```

## 上游和许可

原作者 Nathan Tarasiuk。保留 [MIT License](LICENSE)。[上游说明](UPSTREAM.md)包含原版的构建方式、平台支持和设计文档。上游下载链接提供的是原版发行文件。AVC 的网页和可选组件来自本仓库。
