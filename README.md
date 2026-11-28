# YouTube MP4 下载

在桌面版 YouTube 的普通视频或 Shorts 页面点击「下载 MP4」，选择当前视频提供的分辨率，再点一次即可保存。高清画面和声音分开提供时，本机服务会用 FFmpeg 合并。保存前会校验视频尺寸和音轨。

## 安装（macOS）

1. 在浏览器中安装并启用 [Tampermonkey](https://www.tampermonkey.net/)。
2. 在终端安装依赖。以下命令需要 Homebrew。

   ```sh
   brew install yt-dlp ffmpeg deno
   ```

3. 在本项目目录启动 Bun 或 Python 服务，使用插件期间保持终端开启。使用 Bun 时，第一条命令只需在首次安装时运行。[Bun 安装说明](https://bun.sh/docs/installation)

   ```sh
   brew install oven-sh/bun/bun
   bun local_service.js
   ```

   使用 Python 版本时，启动命令为

   ```sh
   python3 local_service.py
   ```

4. 在装有 Tampermonkey 的浏览器中打开[本机脚本安装页](http://127.0.0.1:17863/youtube-mp4.user.js)，点击「安装」。也可以在 Tampermonkey 管理面板中新建脚本，将编辑器内容替换为 `youtube-mp4.user.js` 的完整内容并保存。

### 从 Python 切换到 Bun

两个版本提供相同的接口。等待现有下载完成，在 Python 服务终端按 Ctrl+C，然后运行 `bun local_service.js`。已安装的脚本会继续连接默认端口 17863。

要同时运行两个版本，可用 `bun local_service.js --port 17864` 启动 Bun，然后在 Tampermonkey 中打开 [Bun 版安装页](http://127.0.0.1:17864/youtube-mp4.user.js) 确认更新。从该地址安装的脚本会把下载请求发往 17864。

## 下载

打开或刷新视频页，在频道的订阅按钮旁点击「下载 MP4」。在 Shorts 中上下滑动后，下载控件会跟随当前短片的频道栏。页面没有显示订阅按钮时，可在普通视频的标题下方或 Shorts 的右下角找到下载入口。按钮和分辨率选择框会随 YouTube 的浅色或深色主题切换。

第一次使用时，如果 Tampermonkey 询问是否允许连接 `127.0.0.1`，请选择允许。分辨率以短边像素显示，例如 `1080`、`720`。选好后再点「下载 MP4」，在 macOS 弹窗中选定保存文件夹。取消会返回分辨率选择。

文件夹选择窗口默认从 `~/Downloads`（下载）打开。确认位置后可以切换视频或关闭标签页，本机服务会继续下载。同名文件会自动加上序号。保存完成后，按钮恢复为「下载 MP4」。可以用以下命令更改弹窗的起始目录。

```sh
bun local_service.js --output-dir "$HOME/Movies/YouTube"
```

Python 版本同样支持 `--output-dir`。

```sh
python3 local_service.py --output-dir "$HOME/Movies/YouTube"
```

服务仅监听本机的 `127.0.0.1`，使用当前网络访问可公开播放的点播视频。直播可在回放生成后下载。遇到解析错误时，可先运行 `brew upgrade yt-dlp`，再重新获取清晰度。[yt-dlp 安装与依赖说明](https://github.com/yt-dlp/yt-dlp#dependencies)
