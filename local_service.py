"""YouTube MP4 油猴脚本的本机下载服务。使用 python3 local_service.py 启动。"""

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


PORT = 17863
HOST = "127.0.0.1"
SCRIPT = Path(__file__).with_name("youtube-mp4.user.js")


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def run_tool(args, timeout=None):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                            encoding="utf-8", errors="replace", timeout=timeout)
    if result.returncode:
        detail = result.stderr.strip().splitlines()
        raise RuntimeError(detail[-1][:800] if detail else f"{args[0]} 运行失败")
    return result.stdout


def yt_dlp(*options):
    command = ["yt-dlp", "--ignore-config", "--no-playlist", "--no-warnings",
               "--no-cache-dir", "--quiet", "--socket-timeout", "25"]
    if not shutil.which("deno") and shutil.which("node"):
        command.extend(["--js-runtimes", "node"])
    return command + list(options)


def watch_url(video_id):
    if not isinstance(video_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        raise RequestError(400, "视频 ID 无效。")
    return "https://www.youtube.com/watch?v=" + video_id


def resolutions(info):
    if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming"):
        raise RequestError(422, "直播结束并生成回放后才能下载。")
    formats = [f for f in info.get("formats", [])
               if not f.get("has_drm") and f.get("ext") != "mhtml"]
    audio = any(f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")
                for f in formats)
    sizes = {(f["width"], f["height"]) for f in formats
             if f.get("width") and f.get("height") and f.get("vcodec") not in (None, "none")
             and (f.get("acodec") not in (None, "none") or audio)}
    if not sizes:
        raise RequestError(422, "没有找到可以同时保存画面和声音的清晰度。")
    return sorted(sizes, key=lambda size: (min(size), max(size)), reverse=True)


def publish(source, directory):
    # Reserve the final name exclusively, then move the verified file on the same volume.
    destination = directory / source.name
    suffix = 1
    while True:
        try:
            destination.touch(exist_ok=False)
            break
        except FileExistsError:
            suffix += 1
            destination = directory / f"{source.stem} ({suffix}).mp4"
    try:
        os.replace(source, destination)
    except OSError:
        destination.unlink()
        raise
    return destination


def download(url, width, height, directory):
    size = f"[width={width}][height={height}]"
    selector = f"bv{size}+ba/b{size}"
    with tempfile.TemporaryDirectory(prefix=".yt-mp4-", dir=directory) as temp:
        run_tool(yt_dlp("--match-filters", "!is_live", "-f", selector,
                        "-S", "vcodec:h264,acodec:aac", "--merge-output-format", "mp4",
                        "--remux-video", "mp4", "--abort-on-unavailable-fragments",
                        "--windows-filenames", "-P", temp, "-o",
                        f"%(title).110B [%(id)s] ({width}x{height}).%(ext)s", "--", url))
        files = list(Path(temp).glob("*.mp4"))
        if len(files) != 1:
            raise RuntimeError("没有生成完整的 MP4 文件，请重新获取清晰度后再试。")
        streams = json.loads(run_tool([
            "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height",
            "-of", "json", str(files[0])
        ], timeout=60))["streams"]
        has_video = any(s.get("codec_type") == "video" and
                        (s.get("width"), s.get("height")) == (width, height) for s in streams)
        if not has_video or not any(s.get("codec_type") == "audio" for s in streams):
            raise RuntimeError("文件校验失败，缺少所选分辨率的视频轨或音轨。")
        return str(publish(files[0], directory))


class Downloads:
    def __init__(self, directory):
        self.directory = directory
        self.jobs = {}
        self.lock = threading.Lock()

    def start(self, url, width, height, choose_folder=False, request_id=None):
        if not all(type(n) is int and 0 < n <= 32768 for n in (width, height)):
            raise RequestError(400, "分辨率无效。")
        if request_id is not None and (not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id)):
            raise RequestError(400, "请求编号无效。")
        target = (url, width, height)
        with self.lock:
            cutoff = time.monotonic() - 3600
            self.jobs = {k: v for k, v in self.jobs.items() if v.get("finished", cutoff) >= cutoff}
            if request_id in self.jobs:
                return request_id
            running = {k: v for k, v in self.jobs.items() if "finished" not in v}
            for job_id, job in running.items():
                if not choose_folder and job["target"] == target:
                    return job_id
            if len(running) >= 2:
                raise RequestError(429, "已有两个任务正在下载，请稍后再试。")
            job_id = request_id or uuid.uuid4().hex
            self.jobs[job_id] = {"state": "choosing" if choose_folder else "running",
                                 "target": None if choose_folder else target}
            threading.Thread(target=self.work, args=(job_id, target, choose_folder), daemon=True).start()
            return job_id

    def work(self, job_id, target, choose_folder):
        try:
            directory = self.directory
            if choose_folder:
                picker = Path(__file__).with_name("choose-folder.applescript")
                selected = run_tool(["osascript", str(picker), str(directory)]).rstrip("\n")
                directory = Path(selected) if selected else None
            if directory is None:
                result = {"state": "cancelled"}
            else:
                with self.lock:
                    self.jobs[job_id]["state"] = "running"
                path = download(*target, directory)
                result = {"state": "done", "path": path}
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
            result = {"state": "error", "error": str(error)}
        with self.lock:
            self.jobs[job_id] = dict(result, finished=time.monotonic())

    def status(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id) if isinstance(job_id, str) else None
            if not job:
                raise RequestError(404, "任务记录已过期或服务已重启，请检查下载目录。")
            return {k: v for k, v in job.items() if k in ("state", "path", "error")}


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, content, mime="application/json; charset=utf-8"):
        body = content if isinstance(content, bytes) else json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.headers.get("Host") == f"{HOST}:{PORT}" and self.path == "/" + SCRIPT.name:
            self.reply(200, SCRIPT.read_bytes(), "application/javascript; charset=utf-8")
        else:
            self.reply(404, {"error": "地址无效。"})

    def do_POST(self):
        try:
            # A web page cannot send these headers cross-origin without a CORS preflight.
            if (self.headers.get("Host") != f"{HOST}:{PORT}"
                    or self.headers.get("X-YT-MP4") != "1"
                    or self.headers.get_content_type() != "application/json"):
                raise RequestError(403, "请求来源无效。")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1024:
                raise RequestError(400, "请求大小无效。")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise RequestError(400, "需要 JSON 对象。")
            result = self.dispatch(data)
        except RequestError as error:
            self.reply(error.status, {"error": str(error)})
        except ValueError:
            self.reply(400, {"error": "数据格式无效。"})
        except subprocess.TimeoutExpired:
            self.reply(504, {"error": "解析超时，请检查本机网络后重试。"})
        except (OSError, RuntimeError) as error:
            self.reply(502, {"error": str(error)})
        else:
            self.reply(200, result)

    def dispatch(self, data):
        if self.path == "/status":
            return self.server.downloads.status(data.get("job"))
        url = watch_url(data.get("video"))
        if self.path == "/formats":
            info = json.loads(run_tool(yt_dlp("-J", "--", url), timeout=90))
            return {"sizes": resolutions(info)}
        if self.path in ("/download", "/save-as"):
            choose_folder = self.path == "/save-as"
            job_id = self.server.downloads.start(url, data.get("width"), data.get("height"),
                                                 choose_folder=choose_folder,
                                                 request_id=data.get("requestId") if choose_folder else None)
            return {"job": job_id}
        raise RequestError(404, "地址无效。")

    def log_request(self, code="-", size="-"):
        if self.path != "/status":
            super().log_request(code, size)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=Path.home() / "Downloads",
                        help="MP4 保存目录（默认为当前用户的 Downloads）")
    args = parser.parse_args()
    missing = [tool for tool in ("yt-dlp", "ffmpeg", "ffprobe") if not shutil.which(tool)]
    if missing:
        parser.exit(1, "缺少命令：" + "、".join(missing) + "。请按 README 安装依赖。\n")
    directory = args.output_dir.expanduser().resolve()
    try:
        directory.mkdir(parents=True, exist_ok=True)
        with ThreadingHTTPServer((HOST, PORT), Handler) as server:
            server.downloads = Downloads(directory)
            print(f"脚本安装地址：http://{HOST}:{PORT}/{SCRIPT.name}\n默认目录：{directory}", flush=True)
            server.serve_forever()
    except OSError as error:
        parser.exit(1, f"服务启动失败：{error}\n")
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
