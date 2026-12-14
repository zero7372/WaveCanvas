'use strict';
// 匯出效能量測：把每格時間拆成「Chromium 產生畫面」「複製像素」「編碼」，比較不同電腦與設定。
// 只在測試時從 Main inspector 包裝模組，app/ 與 electron/ 不含任何量測程式。
// 用法：npm run export:bench [-- --quick] [-- --packaged]
const fs = require('node:fs/promises'), path = require('node:path'), net = require('node:net'), { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..'), packaged = process.argv.includes('--packaged');
const runtimeRoot = packaged ? path.join(path.dirname(process.env.WAVECANVAS_QA_EXE || path.join(root, 'dist/win-unpacked/WaveCanvas.exe')), 'resources/app.asar') : root;
const artifacts = path.join(root, 'dev/tests/artifacts/export-bench-' + (packaged ? 'packaged' : 'development') + '-' + Date.now());
process.env.ELECTRON_CACHE = path.join(root, '.electron-cache'); process.env.electron_config_cache = process.env.ELECTRON_CACHE;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() { const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }
async function launch(profile) {
    const port = await freePort(), exe = packaged ? (process.env.WAVECANVAS_QA_EXE || path.join(root, 'dist/win-unpacked/WaveCanvas.exe')) : require('electron');
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    /* 測試不連網：預先標記剛檢查過更新，讓自動檢查略過（QA 需要時可自行先寫入）。 */ { const fs_ = require('node:fs'), file_ = require('node:path').join(profile, 'update-check.json'); fs_.mkdirSync(profile, { recursive: true }); if (!fs_.existsSync(file_)) fs_.writeFileSync(file_, JSON.stringify({ lastCheckedAt: Date.now() })); }
    const child = spawn(exe, ['--inspect=127.0.0.1:' + port, '--force-prefers-reduced-motion', '--lang=zh-TW', '--user-data-dir=' + profile, ...(packaged ? [] : ['.'])], { cwd: root, env, windowsHide: false });
    let output = '', exited = false; child.stdout.on('data', data => output += data); child.stderr.on('data', data => output += data); child.on('exit', () => exited = true);
    let target; for (let i = 0; i < 200 && !target && !exited; i++) { try { target = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())[0]; } catch {} await wait(50); }
    if (!target) { child.kill(); throw Error('Inspector unavailable: ' + output); }
    const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
    let serial = 0; const pending = new Map();
    socket.addEventListener('message', event => { const data = JSON.parse(event.data); if (pending.has(data.id)) { const callback = pending.get(data.id); pending.delete(data.id); data.error ? callback.reject(Error(data.error.message)) : callback.resolve(data.result); } });
    async function send(method, params = {}) {
        const id = ++serial; return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); child.kill(); socket.close(); reject(Error('Inspector timeout: ' + method + '\n' + output)); }, 40000);
            pending.set(id, { resolve: result => { clearTimeout(timer); resolve(result); }, reject: error => { clearTimeout(timer); reject(error); } }); socket.send(JSON.stringify({ id, method, params })); });
    }
    async function evaluate(expression) { const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || JSON.stringify(result.exceptionDetails)); return result.result?.value; }
    try {
    const main = packaged ? path.join(path.dirname(process.env.WAVECANVAS_QA_EXE || path.join(root, 'dist/win-unpacked/WaveCanvas.exe')), 'resources/app.asar/electron/main.cjs') : path.join(root, 'electron/main.cjs');
    await evaluate(`globalThis.projectQA={electron:process.getBuiltinModule('module').createRequire(${JSON.stringify(main)})('electron'),dialogCalls:[],savePaths:[],openPaths:[],answers:[]};projectQA.electron.app.setPath('userData',${JSON.stringify(profile)});true`);
    await evaluate(`(async()=>{for(let i=0;i<200;i++){const w=projectQA.electron.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html'));if(w&&!w.webContents.isLoading()&&w.isVisible()){projectQA.window=w;return true;}await new Promise(r=>setTimeout(r,50));}throw Error('Window unavailable');})()`);
    await evaluate(`projectQA.electron.dialog.showSaveDialog=async(_w,options)=>{projectQA.dialogCalls.push({type:'save',options});const file=projectQA.savePaths.shift();return file?{canceled:false,filePath:file}:{canceled:true};};projectQA.electron.dialog.showOpenDialog=async(_w,options)=>{projectQA.dialogCalls.push({type:'open',options});const file=projectQA.openPaths.shift();return file?{canceled:false,filePaths:[file]}:{canceled:true};};projectQA.electron.dialog.showMessageBox=async(_w,options)=>{projectQA.dialogCalls.push({type:'message',options});return {response:projectQA.answers.length?projectQA.answers.shift():2};};true`);
    const renderer = code => evaluate(`projectQA.window.webContents.executeJavaScript(${JSON.stringify(code)},true)`);
    async function select(selector, file) {
        await evaluate(`(async()=>{const d=projectQA.window.webContents.debugger;d.attach('1.3');try{const tree=await d.sendCommand('DOM.getDocument');const node=await d.sendCommand('DOM.querySelector',{nodeId:tree.root.nodeId,selector:${JSON.stringify(selector)}});await d.sendCommand('DOM.setFileInputFiles',{nodeId:node.nodeId,files:[${JSON.stringify(file)}]});}finally{d.detach();}})()`); await wait(250);
    }
    return { child, renderer, evaluate, select, exited: () => exited, async finish(discard = true) {
        if (discard) await evaluate('projectQA.answers.push(1);setTimeout(()=>projectQA.window.close(),50);true').catch(() => {});
        else await evaluate('setTimeout(()=>{if(!projectQA.window.isDestroyed())projectQA.window.close();},50);true').catch(() => {});
        socket.close(); for (let i = 0; i < 100 && !exited; i++) await wait(50);
        if (!exited) child.kill(); await fs.appendFile(path.join(artifacts, 'console.txt'), output); return exited;
    } };
    } catch(error) { socket.close(); child.kill(); throw error; }
}



const { execFileSync } = require('node:child_process'), os = require('node:os');
function wav(seconds){const rate=48000,n=Math.round(rate*seconds),b=Buffer.alloc(44+n*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(n*2,40);for(let i=0;i<n;i++)b.writeInt16LE(Math.round(11000*Math.sin(2*Math.PI*96*i/rate)*(1+Math.sin(2*Math.PI*2*i/rate))/2),44+i*2);return b;}
function machine() {
    let gpus = [];
    try { gpus = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json'], { encoding: 'utf8', windowsHide: true })); } catch {}
    const ffmpeg = packaged ? path.join(path.dirname(process.env.WAVECANVAS_QA_EXE || path.join(root, 'dist/win-unpacked/WaveCanvas.exe')), 'resources/ffmpeg/ffmpeg.exe') : path.join(root, 'vendor/ffmpeg/ffmpeg.exe');
    let encoders = [];
    try { encoders = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true }).split('\n').filter(line => /^\s*V/.test(line) && /264|265|hevc|av1/i.test(line)).map(line => line.trim().split(/\s+/)[1]); } catch {}
    return { cpu: os.cpus()[0]?.model.trim(), threads: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30), gpus: [].concat(gpus).map(g => g.Name + ' (' + g.DriverVersion + ')'), ffmpegVideoEncoders: encoders };
}
// x264 單獨的編碼速度（不經過 WaveCanvas），用來判斷編碼會不會成為瓶頸。
function x264Alone(size, seconds) {
    const ffmpeg = path.join(root, 'vendor/ffmpeg/ffmpeg.exe');
    const out = require('node:child_process').spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-benchmark', '-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=60', '-t', String(seconds), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
    const bench = /utime=([\d.]+)s.*rtime=([\d.]+)s/.exec(out.stderr || '');
    return bench ? { size, fps: +(seconds * 60 / Number(bench[2])).toFixed(1), cpuSecondsPerWallSecond: +(Number(bench[1]) / Number(bench[2])).toFixed(1) } : { size, error: (out.stderr || '').slice(-300) };
}
async function run() {
    await fs.mkdir(artifacts, { recursive: true });
    const quick = process.argv.includes('--quick'), report = { date: new Date().toISOString(), machine: machine(), x264Alone: [], cases: [] };
    console.log(JSON.stringify(report.machine, null, 2));
    if (!packaged) for (const [size, seconds] of quick ? [['1920x1080', 5]] : [['1920x1080', 5], ['3840x2160', 2]]) { report.x264Alone.push(x264Alone(size, seconds)); console.log('x264 alone', JSON.stringify(report.x264Alone.at(-1))); }
    const session = await launch(path.join(artifacts, 'profile'));
    try {
        const source = path.join(artifacts, 'bench.wav'); await fs.writeFile(source, wav(6)); await session.select('#audio-file', source);
        await session.renderer('WaveCanvasExportSettings.set(0);VisualizerLyrics.load("[00:00.00]Benchmark lyric line\\n[00:02.00]Second line\\n[00:04.00]Third line","bench.lrc");VisualizerRuntime.updateStandalone({background:{mode:"bassPulse"},lyrics:{enabled:true}});true');
        const main = JSON.stringify(path.join(runtimeRoot, 'electron/main.cjs')), electronFile = name => JSON.stringify(path.join(runtimeRoot, 'electron', name));
        // 包裝 Main 端模組：capture 帶 marks 取得各階段時間；advance 計時；「不編碼」時 FFmpeg 讀完畫面直接丟棄，只另外輸出一格讓流程正常收尾。
        await session.evaluate(`(()=>{const req=process.getBuiltinModule("module").createRequire(${main});
            const render=req(${electronFile('export-render-window.cjs')}),runner=req(${electronFile('ffmpeg-runner.cjs')});
            projectQA.bench={marks:[],advance:[],realArgs:runner.args,runner};const original=render.create;
            render.create=async scale=>{const r=await original(scale),capture=r.capture,advance=r.advance;
                r.capture=index=>{const marks={},started=performance.now();return capture(index,marks).then(frame=>{marks.totalMs=performance.now()-started;projectQA.bench.marks.push(marks);return frame;});};
                r.advance=index=>{const started=performance.now();return advance(index).then(value=>{projectQA.bench.advance.push(performance.now()-started);return value;});};return r;};
            projectQA.bench.nullArgs=(audio,output,count,start,pad,format)=>['-hide_banner','-nostdin','-y','-f','rawvideo','-pixel_format','bgra','-video_size',format.renderWidth+'x'+format.renderHeight,'-framerate',String(format.fps),'-i','pipe:0',
                '-f','lavfi','-i','color=black:s=64x64','-map','0:v','-f','null','NUL','-map','1:v','-frames:v','1','-c:v','libx264','-f','mp4',output];
            return true;})()`);
        const cases = [
            ['1080p60 x264 medium', { resolution: '1080p', fps: 60, preset: 'medium' }, true, 5],
            ['1080p60 no encoding', { resolution: '1080p', fps: 60, preset: 'medium' }, false, 5],
            ...(quick ? [] : [
                ['1080p60 x264 veryfast', { resolution: '1080p', fps: 60, preset: 'veryfast' }, true, 5],
                ['1080p30 no encoding', { resolution: '1080p', fps: 30, preset: 'medium' }, false, 5],
                ['4K60 x264 medium', { resolution: '2160p', fps: 60, preset: 'medium' }, true, 2],
                ['4K60 no encoding', { resolution: '2160p', fps: 60, preset: 'medium' }, false, 2]])
        ];
        for (const [name, format, encode, seconds] of cases) {
            await session.renderer('WaveCanvasExportSettings.setFormat(' + JSON.stringify(format) + ');true');
            await session.evaluate('projectQA.bench.marks=[];projectQA.bench.advance=[];projectQA.bench.runner.args=projectQA.bench.' + (encode ? 'realArgs' : 'nullArgs') + ';true');
            const output = path.join(artifacts, name.replace(/\W+/g, '-') + '.mp4');
            await session.evaluate('(async()=>{const payload=await projectQA.window.webContents.executeJavaScript("WaveCanvasExport.payload()",true);projectQA.done=false;projectQA.error=null;projectQA.window.waveCanvasExportController.startTest(payload,' + JSON.stringify(output) + ',{startTime:0,endTime:' + seconds + '}).then(r=>{projectQA.result=r;projectQA.done=true},e=>{projectQA.error=e.stack;projectQA.done=true});return true})()');
            for (let i = 0; i < 2400 && !await session.evaluate('projectQA.done'); i++) await wait(250);
            const { result, error, marks, advance } = await session.evaluate('({result:projectQA.result,error:projectQA.error,marks:projectQA.bench.marks,advance:projectQA.bench.advance})');
            if (error) throw Error(error);
            // 前 10 格含暖機，不列入平均。
            const steady = marks.slice(10), mean = key => +(steady.reduce((sum, m) => sum + (m[key] || 0), 0) / steady.length).toFixed(1);
            const row = { name, frames: result.frames, msPerFrame: +(result.renderingMs / result.frames).toFixed(1), fps: +(result.frames * 1000 / result.renderingMs).toFixed(1),
                paintWaitMs: mean('paintWaitMs'), bitmapMs: mean('bitmapMs'), cropMs: mean('cropMs'), rendererMs: +(mean('updateMs') + mean('animationMs') + mean('barrierMs')).toFixed(1),
                rejectedPaints: mean('rejectedPaints'), surface: steady[0] ? steady[0].surfaceWidth + 'x' + steady[0].surfaceHeight : null,
                advanceMs: advance.length ? +(advance.reduce((a, b) => a + b, 0) / advance.length).toFixed(1) : null, encoderDrainMs: Math.round(result.encoderDrainMs) };
            report.cases.push(row); console.log(JSON.stringify(row));
        }
    } finally {
        await session.evaluate('if(projectQA.bench)projectQA.bench.runner.args=projectQA.bench.realArgs;true').catch(() => {});
        await session.finish();
        await fs.writeFile(path.join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
    }
    console.log('\n| 情況 | 每格 ms | fps | 產生畫面 | 複製 | 裁切 | 我們的計算 |\n|---|---|---|---|---|---|---|');
    for (const c of report.cases) console.log(`| ${c.name} | ${c.msPerFrame} | ${c.fps} | ${c.paintWaitMs} | ${c.bitmapMs} | ${c.cropMs} | ${c.rendererMs} |`);
    console.log('\n' + path.join(artifacts, 'report.json'));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
