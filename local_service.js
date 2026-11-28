// Run with Bun: bun local_service.js [--port 17863] [--output-dir ~/Downloads]
import { mkdir, mkdtemp, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 17863;
const SCRIPT_NAME = 'youtube-mp4.user.js';
const scriptFile = Bun.file(new URL(SCRIPT_NAME, import.meta.url));
const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function runTool(cmd, timeout) {
    const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
    const proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal });
    const [code, stdout, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ]);
    if (signal?.aborted) throw new RequestError(504, '处理超时，请稍后重试。');
    if (code !== 0) {
        throw new Error(stderr.trim().split('\n').at(-1).slice(0, 800) || `${cmd[0]} 运行失败`);
    }
    return stdout;
}

function ytDlp(...args) {
    const command = ['yt-dlp', '--ignore-config', '--no-playlist', '--no-warnings',
        '--no-cache-dir', '--quiet', '--socket-timeout', '25'];
    if (!Bun.which('deno') && Bun.which('node')) command.push('--js-runtimes', 'node');
    return command.concat(args);
}

function resolutions(info) {
    if (info.is_live || ['is_live', 'is_upcoming'].includes(info.live_status)) {
        throw new RequestError(422, '直播结束并生成回放后才能下载。');
    }
    const formats = (info.formats || []).filter(f => !f.has_drm && f.ext !== 'mhtml');
    const hasAudio = f => f.acodec && f.acodec !== 'none';
    const separateAudio = formats.some(f => f.vcodec === 'none' && hasAudio(f));
    const sizes = new Map();
    for (const f of formats) {
        if (f.width && f.height && f.vcodec && f.vcodec !== 'none' && (hasAudio(f) || separateAudio)) {
            sizes.set(`${f.width}x${f.height}`, [f.width, f.height]);
        }
    }
    if (!sizes.size) throw new RequestError(422, '没有找到可以同时保存画面和声音的清晰度。');
    return [...sizes.values()].sort((a, b) => Math.min(...b) - Math.min(...a) || Math.max(...b) - Math.max(...a));
}

async function publish(source, directory) {
    const stem = basename(source, '.mp4');
    for (let n = 1; ; n++) {
        const name = n === 1 ? `${stem}.mp4` : `${stem} (${n}).mp4`;
        const destination = join(directory, name);
        let reservation;
        try {
            reservation = await open(destination, 'wx');
        } catch (error) {
            if (error.code === 'EEXIST') continue;
            throw error;
        }
        try {
            await reservation.close();
            await rename(source, destination);
            return destination;
        } catch (error) {
            await unlink(destination);
            throw error;
        }
    }
}

async function download(url, width, height, directory) {
    const temp = await mkdtemp(join(directory, '.yt-mp4-'));
    try {
        const size = `[width=${width}][height=${height}]`;
        await runTool(ytDlp('--match-filters', '!is_live', '-f', `bv${size}+ba/b${size}`,
            '-S', 'vcodec:h264,acodec:aac', '--merge-output-format', 'mp4', '--remux-video', 'mp4',
            '--abort-on-unavailable-fragments', '--windows-filenames', '-P', temp, '-o',
            `%(title).110B [%(id)s] (${width}x${height}).%(ext)s`, '--', url));
        const files = (await readdir(temp)).filter(name => name.endsWith('.mp4'));
        if (files.length !== 1) throw new Error('没有生成完整的 MP4 文件，请重新获取清晰度后再试。');
        const source = join(temp, files[0]);
        const { streams } = JSON.parse(await runTool(['ffprobe', '-v', 'error', '-show_entries',
            'stream=codec_type,width,height', '-of', 'json', source], 60_000));
        const video = streams.some(s => s.codec_type === 'video' && s.width === width && s.height === height);
        if (!video || !streams.some(s => s.codec_type === 'audio')) {
            throw new Error('文件校验失败，缺少所选分辨率的视频轨或音轨。');
        }
        return await publish(source, directory);
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}

function createServer(port, directory) {
    const authority = `${HOST}:${port}`;
    const origin = `http://${authority}`;
    const jobs = new Map();

    async function save(job, url, width, height, chooseFolder) {
        let destination = directory;
        if (chooseFolder) {
            const output = await runTool(['osascript', join(import.meta.dir, 'choose-folder.applescript'), directory]);
            destination = output.replace(/\n$/, '');
            if (!destination) return { state: 'cancelled' };
        }
        job.result = { state: 'running' };
        const path = await download(url, width, height, destination);
        return { state: 'done', path };
    }

    function startDownload(url, width, height, chooseFolder, requestId) {
        if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 32768)) {
            throw new RequestError(400, '分辨率无效。');
        }
        if (requestId != null && (typeof requestId !== 'string' || !/^[0-9a-f]{32}$/.test(requestId))) {
            throw new RequestError(400, '请求编号无效。');
        }
        const target = `${url} ${width}x${height}`;
        const cutoff = Date.now() - 3_600_000;
        let running = 0;
        for (const [id, job] of jobs) {
            if (job.finished === undefined) {
                if (!chooseFolder && job.target === target) return id;
                running++;
            } else if (job.finished < cutoff) {
                jobs.delete(id);
            }
        }
        if (jobs.has(requestId)) return requestId;
        if (running >= 2) throw new RequestError(429, '已有两个任务正在下载，请稍后再试。');
        const id = requestId ?? crypto.randomUUID().replaceAll('-', '');
        const job = { target: chooseFolder ? null : target, result: { state: chooseFolder ? 'choosing' : 'running' } };
        jobs.set(id, job);
        save(job, url, width, height, chooseFolder).then(
            result => { job.result = result; },
            error => { job.result = { state: 'error', error: error.message }; },
        ).finally(() => { job.finished = Date.now(); });
        return id;
    }

    async function handle(request) {
        const path = new URL(request.url).pathname;
        if (request.headers.get('Host') !== authority) throw new RequestError(403, '请求来源无效。');
        if (request.method === 'GET' && path === '/' + SCRIPT_NAME) {
            // The same userscript can be installed from either local service.
            const script = (await scriptFile.text()).replace(`http://${HOST}:${DEFAULT_PORT}`, origin);
            return new Response(script, { headers: { ...responseHeaders, 'Content-Type': 'application/javascript; charset=utf-8' } });
        }
        if (request.method !== 'POST' || !['/formats', '/download', '/save-as', '/status'].includes(path)) {
            throw new RequestError(404, '地址无效。');
        }
        const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
        if (type !== 'application/json' || request.headers.get('X-YT-MP4') !== '1') {
            throw new RequestError(403, '请求来源无效。');
        }
        const length = Number(request.headers.get('Content-Length'));
        if (!Number.isInteger(length) || length < 1 || length > 1024) throw new RequestError(400, '请求大小无效。');
        let data;
        try {
            data = await request.json();
        } catch {
            throw new RequestError(400, '数据格式无效。');
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new RequestError(400, '需要 JSON 对象。');
        if (path === '/status') {
            const job = jobs.get(data.job);
            if (!job) throw new RequestError(404, '任务记录已过期或服务已重启，请检查下载目录。');
            return Response.json(job.result, { headers: responseHeaders });
        }
        if (typeof data.video !== 'string' || !/^[\w-]{11}$/.test(data.video)) throw new RequestError(400, '视频 ID 无效。');
        const url = 'https://www.youtube.com/watch?v=' + data.video;
        if (path === '/download' || path === '/save-as') {
            const chooseFolder = path === '/save-as';
            const job = startDownload(url, data.width, data.height, chooseFolder, chooseFolder ? data.requestId : null);
            return Response.json({ job }, { headers: responseHeaders });
        }
        const info = JSON.parse(await runTool(ytDlp('-J', '--', url), 90_000));
        return Response.json({ sizes: resolutions(info) }, { headers: responseHeaders });
    }

    return Bun.serve({
        hostname: HOST, port, development: false, idleTimeout: 105, maxRequestBodySize: 1024,
        fetch: handle,
        error(error) {
            const status = error instanceof RequestError ? error.status : 502;
            return Response.json({ error: error.message }, { status, headers: responseHeaders });
        },
    });
}

try {
    const { values } = parseArgs({ options: {
        port: { type: 'string', default: String(DEFAULT_PORT) },
        'output-dir': { type: 'string', default: join(homedir(), 'Downloads') },
        help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('用法：bun local_service.js [--port 17863] [--output-dir 目录]');
    } else {
        const port = Number(values.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口须为 1 至 65535 的整数。');
        const missing = ['yt-dlp', 'ffmpeg', 'ffprobe'].filter(tool => !Bun.which(tool));
        if (missing.length) throw new Error('缺少命令：' + missing.join('、') + '。请按 README 安装依赖。');
        const directory = resolve(values['output-dir'].replace(/^~(?=\/|$)/, () => homedir()));
        await mkdir(directory, { recursive: true });
        const server = createServer(port, directory);
        console.log(`Bun 服务已启动。脚本安装地址：${server.url}${SCRIPT_NAME}\n默认目录：${directory}`);
    }
} catch (error) {
    console.error('服务启动失败：' + error.message);
    process.exitCode = 1;
}
