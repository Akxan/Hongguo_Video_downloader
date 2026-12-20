// macOS acceptance on this machine: launch the final .app (or the source tree with --dev) with a
// disposable profile, download two episodes of a random trending Hongguo drama and play each for
// ten seconds, muted. Everything it downloads lives in a temporary directory that is removed on exit.
//
//   node scripts/check-mac-app.cjs --app "/path/to/红果短剧.app" [--out result.json]
//   node scripts/check-mac-app.cjs --dev [--out result.json]
//
// The receipt holds titles, episode numbers, sizes and the source provider only: no media
// addresses and no credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { connect, sleep } = require('./fixtures/cdp.cjs');
const pkg = require('../package.json');

const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const dev = args.includes('--dev');
const appPath = option('--app');
const outFile = option('--out');

/** Drop anything that looks like an address or a long identifier before a failure reaches the receipt. */
const clean = text => String(text ?? '')
  .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>）]+/gi, '[地址]')
  .replace(/\b(?:\d{8,}|[a-f0-9]{24,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi, '[编号]')
  .slice(0, 400);

(async () => {
  assert.equal(process.platform, 'darwin');
  assert(dev !== !!appPath, 'Pass exactly one of --dev or --app <path to .app>');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-mac-'));
  const result = { version: pkg.version, mode: dev ? 'source tree (unpackaged)' : 'final .app', arch: process.arch, passed: false, checks: [] };
  let child, cdp;
  try {
    let executable, launchArgs = [], cwd;
    if (dev) {
      executable = require('electron'); launchArgs = [path.resolve(__dirname, '..')]; cwd = path.resolve(__dirname, '..');
      assert(fs.existsSync(path.join(cwd, 'dist-react', 'index.html')), 'Run "npm run build:react" first');
    } else {
      const bundle = path.resolve(appPath);
      const plist = key => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
      assert.equal(plist('CFBundleShortVersionString'), pkg.version, 'The .app must be the version of this source tree');
      executable = path.join(bundle, 'Contents/MacOS', plist('CFBundleExecutable'));
      result.bundleId = plist('CFBundleIdentifier');
      result.executableArch = execFileSync('/usr/bin/lipo', ['-archs', executable], { encoding: 'utf8' }).trim();
      for (const tool of ['ffmpeg', 'ffprobe', 'librempeg']) {
        execFileSync(path.join(bundle, 'Contents/Resources/bin', tool), ['-version'], { stdio: 'pipe', timeout: 15000 });
      }
      result.checks.push('Bundled ffmpeg, ffprobe and librempeg start');
    }
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port; await new Promise(resolve => server.close(resolve));
    const log = fs.openSync(path.join(temp, 'launch.log'), 'w');
    // --mute-audio silences the whole app; the page additionally mutes the video element before it plays.
    child = spawn(executable, [...launchArgs, '--mute-audio', '--use-mock-keychain', '--user-data-dir=' + path.join(temp, 'profile'),
      '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], { cwd, stdio: ['ignore', log, log] });
    fs.closeSync(log);
    cdp = await connect(port);
    await cdp.evaluate(`(async()=>{const deadline=Date.now()+30000;while(!document.querySelector('.sidebar-item')){if(Date.now()>deadline)throw Error('Interface initialization timed out');await new Promise(resolve=>setTimeout(resolve,50));}})()`, 40000);
    const info = await cdp.evaluate('window.electronAPI.getAppInfo()');
    assert.equal(info.version, pkg.version);
    result.checks.push(`Launches its interface and reports ${info.version}`);
    await cdp.evaluate(`(async () => {
      localStorage.setItem('hongguo:language', 'zh-CN');
      window.dispatchEvent(new StorageEvent('storage', { key: 'hongguo:language' }));
      const deadline = Date.now() + 5000;
      while (document.documentElement.lang !== 'zh-CN') {
        if (Date.now() > deadline) throw Error('Interface language did not switch');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    })()`);
    // Keep every real download inside this disposable directory.
    assert.equal((await cdp.evaluate(`(async()=>{const settings=await window.electronAPI.getSettings();
      return window.electronAPI.saveSettings({...settings,root:${JSON.stringify(path.join(temp, 'media'))}});})()`)).success, true);
    result.realPlayback = await cdp.evaluate(`(async()=>{
      window.__hongguoRealDownloadFailure=null;
      const api=window.electronAPI;
      // Like the Linux check: HONGGUO_ACCEPTANCE_SERIES_ID / _EPISODES pin one drama; the default is a random trending one.
      const fixedSeries=${JSON.stringify(process.env.HONGGUO_ACCEPTANCE_SERIES_ID || '')};
      // An unset variable must mean "no pinned episodes": Number('') is 0, which would pin a nonexistent episode 0.
      const fixedEpisodes=${JSON.stringify((process.env.HONGGUO_ACCEPTANCE_EPISODES || '').split(',')
        .map(value => Number(value.trim())).filter(value => Number.isInteger(value) && value > 0))};
      const catalog=fixedSeries?{success:true,results:[{series_id:fixedSeries,series_title:'Release acceptance'}]}
        :await api.browseList({source:'hongguo',category:'hot-real-drama'});
      if(!catalog.success||!catalog.results?.length)throw Error('Real Hongguo catalog unavailable: '+String(catalog.error||''));
      let lastFailure='no playable pair';
      const attempts=[];
      const dramas=[...catalog.results].sort(()=>Math.random()-0.5).slice(0,6);
      for(const drama of dramas){
        const resolved=await api.searchResolve(drama.series_id);
        if(!resolved.success||String(resolved.data?.series_id)!==String(drama.series_id)){lastFailure='Episode list failed: '+String(resolved.error||'');continue}
        const unlocked=resolved.data.episodes.filter(ep=>!ep.locked);
        if(unlocked.length<2){lastFailure='Fewer than two unlocked episodes';continue}
        const start=Math.floor(Math.random()*unlocked.length);
        const episodes=fixedEpisodes.length
          ? fixedEpisodes.map(index=>unlocked.find(episode=>Number(episode.vid_index)===index)).filter(Boolean)
          : [...unlocked.slice(start),...unlocked.slice(0,start)].slice(0,10);
        const states=[];
        for(const episode of episodes){
          if(states.length===2)break;
          try{
            const queued=await api.downloadSingleEpisode(drama.series_id,episode.vid_index,'auto');
            if(!queued.success)throw Error('Download submission failed: '+String(queued.error||''));
            const deadline=performance.now()+180000;
            let downloaded;
            while(performance.now()<deadline){
              const tasks=await api.getDownloadTasks();
              const task=tasks.find(item=>String(item.hongguoInfo?.vid)===String(episode.vid));
              if(task?.status==='completed'&&task.receivedBytes>0){downloaded=task;break;}
              if(task&&['failed','stopped'].includes(task.status)){
                window.__hongguoRealDownloadFailure={title:drama.series_title,episode:episode.vid_index,status:task.status,error:String(task.error||'')};
                throw Error('Download '+task.status+': '+String(task.error||''));
              }
              await new Promise(resolve=>setTimeout(resolve,200));
            }
            if(!downloaded)throw Error('Complete download timed out');
            const previous=document.querySelector('.player-video')?.currentSrc;
            const opened=await api.playSeries({seriesId:drama.series_id,vidIndex:episode.vid_index});
            if(!opened.success)throw Error('Episode could not open: '+String(opened.error||''));
            const playDeadline=performance.now()+60000;
            let requested=false,played=false,requestedAt=0;
            while(performance.now()<playDeadline){
              const video=document.querySelector('.player-video');
              if(video){
                video.muted=true;video.volume=0;
                if(video.currentSrc&&video.currentSrc!==previous&&video.readyState>=2){
                  // The player re-registers a download that has just finished and reloads its source, which can
                  // land after the first play() and leave the episode paused; ask again instead of waiting it out.
                  if(!requested||video.paused&&performance.now()-requestedAt>1000){
                    if(!video.muted||video.volume!==0)throw Error('Video is not muted before playback');
                    requested=true;requestedAt=performance.now();await video.play();
                  }
                  if(video.currentTime>=10){
                    video.pause();
                    const state={episode:episode.vid_index,bytes:downloaded.receivedBytes,actualQuality:downloaded.actualQuality,
                      sourceProvider:downloaded.sourceProvider||'',time:Math.round(video.currentTime*10)/10,
                      width:video.videoWidth,height:video.videoHeight,muted:video.muted,volume:video.volume,paused:video.paused,
                      error:video.error?.code||null,frames:video.getVideoPlaybackQuality().totalVideoFrames,
                      localFile:/^hongguo-local:/.test(video.currentSrc),
                      decoder:document.querySelector('select[aria-label="解码方式"]')?.value};
                    if(!state.width||!state.height||!state.frames||state.error||!state.muted||state.volume!==0)throw Error('Playback validation failed: '+JSON.stringify(state));
                    states.push(state);played=true;break;
                  }
                }
              }
              await new Promise(resolve=>setTimeout(resolve,100));
            }
            if(!played){
              const video=document.querySelector('.player-video');video?.pause();
              throw Error('Playback did not reach ten seconds: '+JSON.stringify({episode:episode.vid_index,
                time:video?.currentTime,width:video?.videoWidth,readyState:video?.readyState,paused:video?.paused,error:video?.error?.code,
                requested,sourceChanged:!!video?.currentSrc&&video.currentSrc!==previous}));
            }
          }catch(error){
            lastFailure=error.message;
            attempts.push({title:drama.series_title,episode:episode.vid_index,failure:error.message});
          }
        }
        if(states.length===2)return {title:resolved.data.series_title||drama.series_title,totalEpisodes:resolved.data.episodes.length,unlockedEpisodes:unlocked.length,states,failedAttempts:attempts};
      }
      throw Error('No two playable real episodes in '+dramas.length+' drama(s): '+lastFailure+' | '+JSON.stringify(attempts).slice(0,1500));
    })()`, 900000);
    assert.equal(result.realPlayback.states.length, 2);
    result.realPlayback.failedAttempts = result.realPlayback.failedAttempts.map(item => ({ ...item, title: clean(item.title), failure: clean(item.failure) }));
    result.checks.push((process.env.HONGGUO_ACCEPTANCE_SERIES_ID ? 'Pinned drama' : 'Random trending drama') + ', episodes ' + result.realPlayback.states.map(item => item.episode).join(' and ')
      + ': complete download and ten seconds of muted playback each');
    result.passed = true;
    console.log('PASS macOS ' + result.mode + ': ' + result.checks.join('; '));
    console.log(JSON.stringify(result.realPlayback, null, 2));
  } catch (error) {
    result.error = clean(error.message);
    if (cdp) try {
      const failure = await cdp.evaluate('window.__hongguoRealDownloadFailure || null', 5000);
      if (failure) result.realDownloadFailure = { title: clean(failure.title), episode: failure.episode, status: failure.status, error: clean(failure.error) };
    } catch {}
    try { result.launchLogTail = clean(fs.readFileSync(path.join(temp, 'launch.log'), 'utf8').slice(-1500)); } catch {}
    throw new Error(result.error);
  } finally {
    cdp?.close(); child?.kill('SIGTERM'); await sleep(1500);
    if (child && child.exitCode === null) { child.kill('SIGKILL'); await sleep(500); }
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');
    // Removes this run's profile and every episode it downloaded.
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error('FAIL ' + error.message); process.exitCode = 1; });
