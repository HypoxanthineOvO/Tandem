"""Real React/Chromium regression: same viewer switches two playable URLs."""
import functools
import http.server
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import threading
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
# This lane needs a React UMD build and a Chromium binary from your own machine.
# Point HYPO_VIDEO_E2E_REACT_DIR at a directory holding
# react/umd/react.development.js and react-dom/umd/react-dom.development.js
# (for example a DSH checkout's node_modules tree), and
# HYPO_VIDEO_E2E_CHROMIUM at the Chromium executable.
REACT_DIR = Path(os.environ['HYPO_VIDEO_E2E_REACT_DIR'])
REACT = REACT_DIR / 'react/umd/react.development.js'
REACT_DOM = REACT_DIR / 'react-dom/umd/react-dom.development.js'
CHROMIUM = os.environ.get('HYPO_VIDEO_E2E_CHROMIUM')

with tempfile.TemporaryDirectory(prefix='video-switch-') as tmp:
    target = Path(tmp)
    for name, color in [('first', 'red'), ('second', 'blue')]:
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', f'color=c={color}:s=64x64:d=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(target / f'{name}.mp4')], check=True)
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.do_GET()
        def do_GET(self):
            route = urlparse(self.path)
            sources = {'/react.js': REACT, '/react-dom.js': REACT_DOM, '/client.js': ROOT / 'client.js'}
            if route.path == '/video':
                source = target / Path(parse_qs(route.query)['path'][0]).name
                data, mime = source.read_bytes(), 'video/mp4'
            elif route.path in sources:
                data, mime = sources[route.path].read_bytes(), 'application/javascript; charset=utf-8'
            else:
                data, mime = b'<div id="root"></div><script src="/react.js"></script><script src="/react-dom.js"></script>', 'text/html; charset=utf-8'
            code=200;extra={}
            if route.path=='/video':
                extra['etag']='\"'+str(source.stat().st_mtime_ns)+'\"';extra['cache-control']='no-store'
                extra['accept-ranges']='bytes';match=re.fullmatch(r'bytes=(\d+)-(\d*)',self.headers.get('Range',''))
                if match:
                    total=len(data);start=int(match[1]);end=min(int(match[2]) if match[2] else total-1,total-1)
                    if start>=total:self.send_response(416);self.end_headers();return
                    extra['content-range']=f'bytes {start}-{end}/{total}';data=data[start:end+1];code=206
            self.send_response(code)
            for key,value in extra.items():self.send_header(key,value)
            self.send_header('content-type', mime)
            self.send_header('content-length', len(data))
            self.end_headers()
            if self.command!='HEAD':
                try:self.wfile.write(data)
                except (BrokenPipeError,ConnectionResetError):pass
        def log_message(self, *_):
            pass
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROMIUM or None, headless=True, args=['--no-sandbox'])
            page = browser.new_page()
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.evaluate('''() => {
              window.__ModuleLoader__={load: entry=>{const plugin=entry.factory(id=>{if(id==='react')return React;throw Error(id)});plugin.apply({effect:fn=>fn(),betterSidebar:{registerFileViewer:viewer=>{window.View=viewer.component;return ()=>{}}}})}};
              window.root=ReactDOM.createRoot(document.getElementById('root'));
              window.show=name=>root.render(React.createElement(View,{scope:{sessionId:'fixture'},path:'/'+name+'.mp4',title:name}));
            }''')
            page.add_script_tag(url='/client.js')
            evidence = []
            for name in ['first', 'second']:
                page.evaluate('(name)=>show(name)', name)
                page.wait_for_function('(name)=>{const v=document.querySelector("video");return v && v.readyState>=1 && v.currentSrc.includes(name+".mp4") && v.videoWidth===64}', arg=name)
                evidence.append(page.locator('video').evaluate('(v)=>({src:v.currentSrc,width:v.videoWidth,duration:v.duration})'))
            assert evidence[0]['src'] != evidence[1]['src']

            assert not page.locator('video').evaluate('(v)=>v.controls'), 'Only the controlled timeline should be present'
            page.evaluate('''() => {
              window.commits=[];
              const v=document.querySelector('video');const descriptor=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'currentTime');
              Object.defineProperty(v,'currentTime',{get(){return descriptor.get.call(this)},set(value){window.commits.push(value);descriptor.set.call(this,value)}});
            }''')
            slider=page.get_by_role('slider',name='播放进度',exact=True)
            box=slider.bounding_box();start=box['x']+9;end=box['x']+box['width']*.6;y=box['y']+box['height']/2
            page.mouse.move(start,y);page.mouse.down()
            for i in range(1,16):page.mouse.move(start+(end-start)*i/15,y)
            assert page.evaluate('commits.length')==0, 'Dragging must not seek intermediate positions'
            assert page.locator('video').evaluate('(v)=>v.currentTime')==0
            page.mouse.up();page.wait_for_timeout(500);page.wait_for_function('!document.querySelector("video").seeking')
            assert page.evaluate('commits.length')==1, 'One release must produce exactly one seek'
            committed=page.locator('video').evaluate('(v)=>v.currentTime')
            assert 10<committed<14, {"committed":committed,"commits":page.evaluate("commits"),"box":box,"video":page.locator("video").evaluate("v=>({ready:v.readyState,duration:v.duration,error:v.error?.code,seekable:Array.from({length:v.seekable.length},(_,i)=>[v.seekable.start(i),v.seekable.end(i)])})")}
            assert page.locator('video').evaluate('(v)=>v.paused'), 'Scrubbing paused video must keep it paused'
            page.mouse.move(end,y);page.mouse.down();page.mouse.move(start+box['width']*.2,y)
            slider.dispatch_event('pointercancel',{'pointerId':1})
            page.mouse.up()
            assert page.evaluate('commits.length')==1, 'Pointer cancellation must not seek'
            assert abs(page.locator('video').evaluate('(v)=>v.currentTime')-committed)<.01
            slider.focus();page.keyboard.press('ArrowLeft');page.wait_for_function('!document.querySelector("video").seeking')
            assert page.evaluate('commits.length')==2
            assert abs(page.locator('video').evaluate('(v)=>v.currentTime')-(committed-5))<.05
            held_count=page.evaluate('commits.length')
            page.keyboard.down('ArrowLeft');page.keyboard.down('ArrowLeft');page.keyboard.down('ArrowLeft')
            assert page.evaluate('commits.length')==held_count, 'Held keys must only preview, not repeatedly seek'
            page.keyboard.up('ArrowLeft');page.wait_for_function('!document.querySelector("video").seeking')
            assert page.evaluate('commits.length')==held_count+1
            touch=page.context.new_cdp_session(page)
            touch.send('Emulation.setTouchEmulationEnabled',{'enabled':True,'maxTouchPoints':2})
            touch_count=page.evaluate('commits.length')
            touch.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[{'x':start,'y':y,'id':1}]})
            touch.send('Input.dispatchTouchEvent',{'type':'touchMove','touchPoints':[{'x':end,'y':y,'id':1}]})
            touch.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[{'x':end,'y':y,'id':1},{'x':end+20,'y':y+20,'id':2}]})
            slider.dispatch_event('pointerup',{'pointerId':999,'isPrimary':False})
            assert page.evaluate('commits.length')==touch_count, 'Second finger release must not commit the first drag'
            touch.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]})
            page.wait_for_function('!document.querySelector("video").seeking')
            assert page.evaluate('commits.length')==touch_count+1
            touch.send('Emulation.setTouchEmulationEnabled',{'enabled':False})
            page.get_by_role('button',name='播放',exact=True).click();page.wait_for_function('!document.querySelector("video").paused')
            page.mouse.move(start+box['width']*.25,y);page.mouse.down();page.mouse.move(start+box['width']*.4,y);page.mouse.up()
            page.wait_for_function('!document.querySelector("video").paused && !document.querySelector("video").seeking')
            page.get_by_role('button',name='暂停',exact=True).click()
            page.mouse.move(start+box['width']*.4,y);page.mouse.down();page.mouse.move(start+box['width']*.8,y)
            page.locator('video').evaluate('(v)=>{v.volume=.35;v.muted=true}');page.wait_for_timeout(50)
            page.evaluate("show('first')");page.wait_for_function('document.querySelector("video").readyState>=2 && document.querySelector("video").currentSrc.includes("first.mp4")')
            page.mouse.up();page.wait_for_timeout(100)
            assert page.locator('video').evaluate('(v)=>v.currentTime')==0, 'Changing files must cancel a pending drag'
            assert page.locator('video').evaluate('(v)=>v.paused')
            assert page.locator('video').evaluate('(v)=>v.muted && Math.abs(v.volume-.35)<.001'), 'Switching files should preserve audio preference'
            page.evaluate('''() => {
                const v=document.querySelector('video'),descriptor=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'currentTime');
                window.releaseDelayedSeek=null;
                Object.defineProperty(v,'currentTime',{configurable:true,get(){return descriptor.get.call(this)},set(value){window.releaseDelayedSeek=()=>descriptor.set.call(this,value)}});
            }''')
            slider=page.get_by_role('slider',name='播放进度',exact=True);box=slider.bounding_box();y=box['y']+box['height']/2
            page.mouse.move(box['x']+9,y);page.mouse.down();page.mouse.move(box['x']+box['width']*.7,y);page.mouse.up()
            assert float(slider.input_value())>12, 'The thumb must remain at the destination while seek is pending'
            assert page.locator('video').evaluate('(v)=>v.currentTime')==0
            page.evaluate('releaseDelayedSeek()');page.wait_for_function('!document.querySelector("video").seeking')
            page.evaluate("delete document.querySelector('video').currentTime")
            page.get_by_role('combobox',name='播放速度',exact=True).select_option('2')
            old_src=page.locator('video').evaluate('(v)=>v.currentSrc')
            assert 'version=' in old_src, 'The media source must be pinned to HEAD ETag'
            page.locator('video').evaluate('(v)=>{v.currentTime=5}');page.wait_for_function('!document.querySelector("video").seeking')
            (target/'first.mp4').write_bytes((target/'second.mp4').read_bytes())
            page.get_by_role('button',name='重新加载视频',exact=True).click()
            page.wait_for_function('(old)=>{const v=document.querySelector("video");return v.readyState>=2 && !v.seeking && v.currentSrc!==old && Math.abs(v.currentTime-5)<.1}',arg=old_src)
            assert page.locator('video').evaluate('(v)=>v.paused')
            assert page.locator('video').evaluate('(v)=>v.playbackRate')==2, 'Reload must preserve selected speed'
            before_auto=page.locator('video').evaluate('(v)=>v.currentSrc')
            (target/'first.mp4').write_bytes((target/'second.mp4').read_bytes())
            page.locator('video').dispatch_event('error')
            page.wait_for_function('(old)=>{const v=document.querySelector("video");return v.readyState>=2 && !v.seeking && v.currentSrc!==old && Math.abs(v.currentTime-5)<.1}',arg=before_auto)
            page.evaluate('''() => {
                const original=window.fetch;window.delayedHead=false;window.oldHeadAborted=false;
                window.fetch=(url,options)=>{
                    if(options?.method==='HEAD'&&String(url).includes('second.mp4')&&!window.delayedHead){
                        window.delayedHead=true;options.signal.addEventListener('abort',()=>window.oldHeadAborted=true);
                        return new Promise(resolve=>{window.releaseOldHead=()=>original(url,{...options,signal:undefined}).then(resolve)})
                    }
                    return original(url,options);
                };
            }''')
            page.evaluate("show('second')");page.wait_for_function('window.delayedHead')
            page.evaluate("show('first')");page.wait_for_function('document.querySelector("video").readyState>=2 && document.querySelector("video").currentSrc.includes("first.mp4")')
            page.evaluate('releaseOldHead()');page.wait_for_timeout(100)
            assert page.evaluate('oldHeadAborted'), 'Switching files must abort the old metadata request'
            assert page.locator('video').evaluate('(v)=>v.currentSrc.includes("first.mp4")'), 'Late metadata must not replace the active source'
            page.screenshot(path=str(ROOT/'.tmp/controlled-player-regression.png'))
            browser.close()
            print(json.dumps({'twoVideoSwitch': 'passed', 'singleSeekPerDrag': True, 'pointerCancel': True, 'keyboardSeek': True, 'heldKeySingleCommit': True, 'multiTouchOwnership': True, 'preservesPlayPause': True, 'switchCancelsPending': True, 'versionPinned': True, 'reloadPreservesTime': True, 'reloadPreservesSpeed': True, 'pendingSeekThumbStays': True, 'changedVersionRecovers': True, 'metadataAbortAndLateResponse': True, 'loaded': evidence}))
    finally:
        server.shutdown()
