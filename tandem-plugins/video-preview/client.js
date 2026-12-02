/*!
 * dsh-video-preview — client half (browser bundle).
 *
 * Registers a file viewer with dsh-better-sidebar via `ctx.betterSidebar`
 * so video files open in the sidebar editor as an inline <video> player.
 *
 * Bundle format: the official DSH client-bundle shape — a lazy-CJS closure
 * registered with window.__ModuleLoader__.load({ id, factory }). `react` is
 * an external resolved from the shell's module table at runtime; everything
 * else is inlined. The viewer streams from the plugin's own /video host route
 * (HTTP Range → seeking works), falling back to the built-in download route.
 */
window.__ModuleLoader__.load({
  id: "dsh-video-preview",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    "use strict";

    // src/client/index.js
    var import_react = require("react");

    /** File extensions this viewer claims (lowercase, no dot). */
    var VIDEO_EXTS = [
      "mp4", "webm", "mov", "qt", "m4v", "mkv", "avi", "wmv", "flv",
      "ogv", "mpeg", "mpg", "3gp", "3g2", "m2ts"
    ];

    /** Absolute URL of the plugin's range-capable video route. */
    function videoUrl(scope, path) {
      var params = new URLSearchParams({ sessionId: scope.sessionId, path: path });
      if (scope.cwd !== undefined && scope.cwd !== "") params.set("cwd", scope.cwd);
      return "/video?" + params.toString();
    }

    /** Absolute URL of the built-in download route (fallback for formats the
     *  browser cannot decode — the <video> onError path still lets the user
     *  grab the raw file). */
    function downloadUrl(scope, path) {
      return videoUrl(scope,path)+"&download=1";
    }

    /**
     * Settings-inventory glyph in the app's outline style (16px, 1.5px
     * stroke, currentColor): a video screen with a filled play triangle.
     */
    function IconVideoOutline16(size) {
      return import_react.createElement("svg", {
        width: size,
        height: size,
        viewBox: "0 0 16 16",
        fill: "none",
        xmlns: "http://www.w3.org/2000/svg"
      }, [
        import_react.createElement("rect", {
          key: "frame",
          x: 1.5,
          y: 3,
          width: 13,
          height: 10,
          rx: 2,
          stroke: "currentColor",
          strokeWidth: 1.5
        }),
        import_react.createElement("path", {
          key: "play",
          d: "m6 5.75 4.25 2.25L6 10.25z",
          fill: "currentColor",
          stroke: "none"
        })
      ]);
    }

    var METADATA_DEADLINE_MS = 15000;

    /** ReactNode: the inline player. Props = FileViewerProps. */
    function VideoView(props) {
      var h=import_react.createElement, url=videoUrl(props.scope,props.path), dl=downloadUrl(props.scope,props.path);
      var ref=import_react.useRef(null), shell=import_react.useRef(null), drag=import_react.useRef(null), generation=import_react.useRef(0);
      var audioPreference=import_react.useRef({volume:1,muted:false,lastNonzero:null}), reload=import_react.useRef(null), restore=import_react.useRef(null), activeVersion=import_react.useRef(null), playbackIntent=import_react.useRef(false);
      var pending=import_react.useRef(null), frame=import_react.useRef(null), ignorePointer=import_react.useRef(false), seekDeadline=import_react.useRef(null);
      var state=import_react.useState({time:0,duration:0,paused:true,volume:1,muted:false,buffered:[]}), media=state[0], setMedia=state[1];
      var statusState=import_react.useState('loading'), status=statusState[0], setStatus=statusState[1];
      var errorState=import_react.useState(''), error=errorState[0], setError=errorState[1];
      var draftState=import_react.useState(null), draft=draftState[0], setDraft=draftState[1];
      var rateState=import_react.useState(1), rate=rateState[0], setRate=rateState[1], rateRef=import_react.useRef(1);
      function sync(){var v=ref.current;if(!v)return;var ranges=[];for(var i=0;i<v.buffered.length;i++)ranges.push([v.buffered.start(i),v.buffered.end(i)]);setMedia({time:v.currentTime||0,duration:Number.isFinite(v.duration)?v.duration:0,paused:v.paused,volume:v.volume,muted:v.muted,buffered:ranges});}
      function syncVolume(){
        var v=ref.current, preference=audioPreference.current;
        if(!v)return;
        if(v.volume>0&&v.volume!==preference.volume)preference.lastNonzero=v.volume;
        preference.volume=v.volume;preference.muted=v.muted;
        sync();
      }
      function toggleMute(){
        var v=ref.current;
        if(!v)return;
        if(v.muted||v.volume===0){
          var last=audioPreference.current.lastNonzero;
          if(v.volume===0&&last!==null)v.volume=last;
          v.muted=false;
        }else v.muted=true;
        syncVolume();
      }
      function changeVolume(event){
        var v=ref.current;
        if(!v)return;
        v.volume=Number(event.currentTarget.value);
        if(v.volume>0){audioPreference.current.lastNonzero=v.volume;v.muted=false;}
        syncVolume();
      }
      function play(){playbackIntent.current=true;var v=ref.current, current=generation.current;if(!v)return;var result=v.play();if(result&&result.catch)result.catch(function(e){if(current!==generation.current)return;if(e.name==='AbortError')return;setError(e.name==='NotAllowedError'?'浏览器没有允许播放，请再次点击播放。':e.name==='NotSupportedError'?'浏览器不支持这段视频的编码，请下载后打开。':'播放未成功，请重试或下载。');setStatus('error');sync();});}
      function cancelFrame(){if(seekDeadline.current!==null)clearTimeout(seekDeadline.current);seekDeadline.current=null;var v=ref.current;if(frame.current!==null&&v&&v.cancelVideoFrameCallback)v.cancelVideoFrameCallback(frame.current);frame.current=null;pending.current=null;}
      function commit(value,resume){var v=ref.current;if(!v||!Number.isFinite(v.duration)||v.duration<=0)return;var target=Math.max(0,Math.min(v.duration,value));setDraft(null);if(Math.abs(v.currentTime-target)<.01){if(resume)play();return;}cancelFrame();pending.current=target;setError('');setStatus('seeking');seekDeadline.current=setTimeout(function(){if(pending.current!==null){setError('定位画面耗时较长，可以重试或下载。');setStatus('error');}},15000);if(v.requestVideoFrameCallback){var current=generation.current;var observe=function(_now,meta){if(current!==generation.current||pending.current===null)return;if(Math.abs(meta.mediaTime-pending.current)<.25){frame.current=null;pending.current=null;setStatus('ready');sync();}else frame.current=v.requestVideoFrameCallback(observe);};frame.current=v.requestVideoFrameCallback(observe);}v.currentTime=target;sync();if(resume)play();}
      function begin(e){if(e.isPrimary===false||(typeof e.button==='number'&&e.button!==0)){e.preventDefault();return;}ignorePointer.current=false;var v=ref.current;if(!v||drag.current||!Number.isFinite(v.duration))return;drag.current={kind:'pointer',resume:!v.paused,pointer:e.pointerId};v.pause();setDraft(Number(e.currentTarget.value));try{e.currentTarget.setPointerCapture(e.pointerId);}catch(_e){} }
      function finish(e){if(ignorePointer.current){if(ignorePointer.current===true||ignorePointer.current===e.pointerId)ignorePointer.current=false;return;}var active=drag.current;if(!active||active.kind!=='pointer'||e.pointerId!==active.pointer)return;var value=Number(e.currentTarget.value);drag.current=null;try{e.currentTarget.releasePointerCapture(active.pointer);}catch(_e){}commit(value,active.resume);}
      function cancel(e){var active=drag.current;if(!active||(typeof e?.pointerId==='number'&&active.kind==='pointer'&&e.pointerId!==active.pointer))return;ignorePointer.current=active.kind==='pointer'?active.pointer:true;drag.current=null;setDraft(null);if(e&&e.currentTarget){e.currentTarget.value=String(ref.current?ref.current.currentTime:0);try{e.currentTarget.releasePointerCapture(active.pointer);}catch(_e){}}if(active.resume)play();}
      function change(e){if(ignorePointer.current)return;var value=Number(e.currentTarget.value);if(drag.current)setDraft(value);else commit(value,false);}
      function toggle(){var v=ref.current;if(!v)return;setError('');if(v.paused)play();else{playbackIntent.current=false;v.pause();}}
      function fullscreen(){var v=ref.current, container=shell.current;if(!v)return;if(document.fullscreenElement){document.exitFullscreen().catch(function(){});return;}if(container&&container.requestFullscreen){container.requestFullscreen().catch(function(){setError('无法进入全屏，请检查浏览器权限。');});}else if(v.webkitEnterFullscreen)v.webkitEnterFullscreen();else setError('当前浏览器不支持全屏。');}
      import_react.useEffect(function(){
        var v=ref.current, disposed=false, inFlight=null, updates=[];
        activeVersion.current=null;playbackIntent.current=false;
        function cancelMetadata(){
          if(!inFlight)return;
          var request=inFlight;
          inFlight=null;
          clearTimeout(request.deadline);
          request.controller.abort();
        }
        async function load(mode){
          if(disposed||!v||(mode==='if-changed'&&inFlight))return;
          var time=mode==='initial'?0:v.currentTime,resume=mode==='initial'?false:playbackIntent.current;
          cancelMetadata();
          var request={controller:new AbortController(),deadline:null};
          inFlight=request;
          request.deadline=setTimeout(function(){
            if(inFlight!==request)return;
            cancelMetadata();
            if(mode!=='if-changed'){
              setError('读取视频信息超时，请重试或下载。');
              setStatus('error');
            }
          },METADATA_DEADLINE_MS);
          if(mode!=='if-changed'){generation.current++;cancelFrame();if(drag.current)ignorePointer.current=drag.current.kind==='pointer'?drag.current.pointer:true;drag.current=null;setDraft(null);setStatus('loading');setError('');v.pause();}
          try{
            var response=await fetch(url,{method:'HEAD',cache:'no-store',credentials:'same-origin',signal:request.controller.signal});
            if(inFlight!==request)return;
            if(!response.ok){var failure=new Error('metadata');failure.httpStatus=response.status;throw failure;}
            var version=response.headers.get('etag');if(!version)throw new Error('missing-validator');
            if(mode==='if-changed'&&version===activeVersion.current)return;
            if(mode==='if-changed'){
              updates=updates.filter(function(at){return Date.now()-at<10000;});
              if(updates.length>=2){setError('视频仍在更新，请稍后重新加载。');setStatus('error');return;}
              updates.push(Date.now());generation.current++;cancelFrame();drag.current=null;setDraft(null);setStatus('loading');setError('');v.pause();
            }
            activeVersion.current=version;restore.current={time:time,resume:resume,generation:generation.current};
            setMedia({time:0,duration:0,paused:true,volume:audioPreference.current.volume,muted:audioPreference.current.muted,buffered:[]});
            v.volume=audioPreference.current.volume;v.muted=audioPreference.current.muted;v.defaultPlaybackRate=rateRef.current;v.playbackRate=rateRef.current;
            v.src=url+'&version='+encodeURIComponent(version);v.load();
          }catch(e){
            if(inFlight!==request||mode==='if-changed')return;
            setError(e.httpStatus===401?'登录已失效，请重新登录。':e.httpStatus===403?'没有权限预览这段视频。':e.httpStatus===404?'找不到这段视频，请检查文件是否已移动。':'无法读取视频信息，请重试或下载。');setStatus('error');
          }finally{
            clearTimeout(request.deadline);
            if(inFlight===request)inFlight=null;
          }
        }
        reload.current=load;void load('initial');
        return function(){disposed=true;cancelMetadata();reload.current=null;restore.current=null;generation.current++;if(seekDeadline.current!==null)clearTimeout(seekDeadline.current);seekDeadline.current=null;if(drag.current)ignorePointer.current=drag.current.kind==='pointer'?drag.current.pointer:true;drag.current=null;pending.current=null;if(v){if(frame.current!==null&&v.cancelVideoFrameCallback)v.cancelVideoFrameCallback(frame.current);frame.current=null;v.pause();v.removeAttribute('src');v.load();}};
      },[url]);
      function clock(value){var seconds=Math.max(0,Math.floor(value||0));return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');}
      var shown=draft!==null?draft:pending.current!==null?pending.current:media.time, duration=media.duration;
      function icon(kind){var paths={play:'M5 3l8 5-8 5z',pause:'M5 3v10M11 3v10',speaker:'M2 6h3l4-3v10l-4-3H2z M11 5a4 4 0 0 1 0 6 M13 3a7 7 0 0 1 0 10',muted:'M2 6h3l4-3v10l-4-3H2z M11 6l4 4 M15 6l-4 4',fullscreen:'M2 6V2h4 M10 2h4v4 M14 10v4h-4 M6 14H2v-4',refresh:'M13 5a5.5 5.5 0 1 0 .5 5 M13.5 1.5v4h-4'};return h('svg',{key:'icon',width:16,height:16,viewBox:'0 0 16 16','aria-hidden':true,focusable:false,style:{display:'inline-block',verticalAlign:'middle'}},h('path',{d:paths[kind],fill:kind==='play'?'currentColor':'none',stroke:'currentColor',strokeWidth:kind==='pause'?2.5:1.4,strokeLinecap:'round',strokeLinejoin:'round'}));}
      var button=function(key,label,action,text,disabled){return h('button',{key:key,type:'button','aria-label':label,title:label,onClick:action,disabled:!!disabled},text||label);};
      var notice=error|| (status==='loading'?'正在加载视频…':status==='seeking'?'正在定位画面…':status==='buffering'?'正在缓冲…':'');
      return h('div',{className:'dsh-video-player',ref:shell},[
        h('style',{key:'css'},'.dsh-video-player{height:100%;min-width:0;min-height:0;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;padding:12px;color:var(--dsw-alias-label-primary,#ddd);background:var(--dsw-alias-bg-layer-1,#151515)}.dsh-video-player:fullscreen{background:var(--dsw-alias-bg-layer-1,#151515);padding:20px}.dsh-video-player button,.dsh-video-player select{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-2,#222);border:1px solid var(--dsw-alias-border-l2,#7776);border-radius:6px;padding:5px 9px;cursor:pointer}.dsh-video-player button:disabled{opacity:.45;cursor:default}.dsh-video-player button:focus-visible,.dsh-video-player input:focus-visible,.dsh-video-player select:focus-visible{outline:2px solid #9db7ff;outline-offset:2px}.dsh-video-timeline{position:relative;min-height:28px;flex:none;display:flex;align-items:center}.dsh-video-track{position:absolute;left:8px;right:8px;height:5px;border-radius:4px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#ddd) 14%,transparent);overflow:hidden;pointer-events:none}.dsh-video-buffer,.dsh-video-played{position:absolute;height:100%;background:color-mix(in srgb,var(--dsw-alias-label-primary,#ddd) 38%,transparent)}.dsh-video-played{background:var(--dsw-alias-business-primary,#9db7ff)}.dsh-video-timeline input{appearance:none;-webkit-appearance:none;position:relative;width:100%;height:28px;margin:0;background:transparent;cursor:pointer;touch-action:none}.dsh-video-timeline input::-webkit-slider-runnable-track{height:5px;background:transparent}.dsh-video-timeline input::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;margin-top:-5.5px;border-radius:50%;background:var(--dsw-alias-business-primary,#9db7ff);border:1px solid var(--dsw-alias-business-primary,#9db7ff)}.dsh-video-timeline input::-moz-range-track{height:5px;background:transparent}.dsh-video-timeline input::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-business-primary,#9db7ff);border:1px solid var(--dsw-alias-business-primary,#9db7ff)}.dsh-video-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none;font-size:12px}.dsh-video-controls .dsh-video-volume{width:70px;max-width:18vw}.dsh-video-time{font-variant-numeric:tabular-nums;white-space:nowrap}.dsh-video-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}.dsh-video-notice{font-size:12px;min-height:16px;color:var(--dsw-alias-label-secondary,#aaa)}'),
        h('video',{key:url,ref:ref,controls:false,preload:'metadata',playsInline:true,onClick:toggle,onLoadedMetadata:function(){sync();var saved=restore.current;restore.current=null;if(saved&&saved.generation===generation.current){if(saved.time>0)commit(saved.time,saved.resume);else if(saved.resume)play();}},onLoadedData:function(){if(pending.current===null)setStatus('ready');sync();},onTimeUpdate:sync,onProgress:sync,onDurationChange:sync,onVolumeChange:syncVolume,onPlay:sync,onPause:sync,onEnded:function(){playbackIntent.current=false;sync();},onWaiting:function(){if(!drag.current)setStatus(pending.current!==null?'seeking':'buffering');},onPlaying:function(){if(pending.current===null)setStatus('ready');sync();},onCanPlay:function(){if(pending.current===null)setStatus('ready');sync();},onSeeked:function(){cancelFrame();setError('');setStatus('ready');sync();},onError:function(){var code=ref.current&&ref.current.error&&ref.current.error.code;setError(code===3?'视频解码失败，请重试或下载后打开。':code===4?'浏览器不支持该视频编码，请下载后打开。':'视频读取失败，请重试或下载。');setStatus('error');if(reload.current)void reload.current('if-changed');},style:{width:'100%',flex:'1 1 auto',minHeight:0,objectFit:'contain',background:'#000',borderRadius:6}}),
        h('div',{key:'notice',className:'dsh-video-notice',role:'status','aria-live':'polite'},draft!==null?'松开后跳转到 '+clock(draft):notice),
        h('div',{key:'timeline',className:'dsh-video-timeline'},[
          h('div',{key:'track',className:'dsh-video-track','aria-hidden':true},media.buffered.map(function(range,i){return h('span',{key:i,className:'dsh-video-buffer',style:{left:(duration?range[0]/duration*100:0)+'%',width:(duration?(range[1]-range[0])/duration*100:0)+'%'}});}).concat([h('span',{key:'played',className:'dsh-video-played',style:{left:0,width:(duration?shown/duration*100:0)+'%'}})])),
          h('input',{key:'range',type:'range',min:0,max:duration||1,step:.01,value:shown,disabled:!duration,'aria-label':'播放进度','aria-valuetext':clock(shown)+' / '+clock(duration),onPointerDown:begin,onPointerUp:finish,onPointerCancel:cancel,onLostPointerCapture:function(e){if(drag.current)cancel(e);},onChange:change,onKeyDown:function(e){if(e.key==='Escape'&&drag.current){e.preventDefault();cancel(e);return;}if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(e.key)&&(!drag.current||drag.current.kind==='keyboard')){e.preventDefault();ignorePointer.current=false;var v=ref.current;if(!v||!duration)return;if(!drag.current){drag.current={kind:'keyboard',resume:!v.paused,target:v.currentTime};v.pause();}var current=drag.current.target,delta=e.shiftKey?1:5;var target=e.key==='Home'?0:e.key==='End'?duration:current+(e.key==='PageUp'?duration*.1:e.key==='PageDown'?-duration*.1:e.key==='ArrowLeft'||e.key==='ArrowDown'?-delta:delta);drag.current.target=Math.max(0,Math.min(duration,target));setDraft(drag.current.target);}},onKeyUp:function(e){if(drag.current?.kind==='keyboard'&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(e.key)){var active=drag.current;drag.current=null;commit(active.target,active.resume);}},onBlur:function(e){if(drag.current?.kind==='keyboard')cancel(e);}})
        ]),
        h('div',{key:'controls',className:'dsh-video-controls'},[
          button('play',media.paused?'播放':'暂停',toggle,[icon(media.paused?'play':'pause'),media.paused?' 播放':' 暂停'],!duration),
          h('span',{key:'time',className:'dsh-video-time'},clock(shown)+' / '+clock(duration)),
          button('mute',media.muted||media.volume===0?'取消静音':'静音',toggleMute,icon(media.muted||media.volume===0?'muted':'speaker')),
          h('input',{key:'volume',className:'dsh-video-volume',type:'range',min:0,max:1,step:.05,value:media.muted?0:media.volume,'aria-label':'音量',onChange:changeVolume}),
          h('select',{key:'speed','aria-label':'播放速度',value:rate,onChange:function(e){var value=Number(e.currentTarget.value);setRate(value);rateRef.current=value;if(ref.current){ref.current.defaultPlaybackRate=value;ref.current.playbackRate=value;}}},[.5,1,1.25,1.5,2].map(function(value){return h('option',{key:value,value:value},value+'×');})),
          button('full','全屏',fullscreen,icon('fullscreen')),
          h('span',{key:'title',className:'dsh-video-title',title:props.path},props.title),
          button('retry',status==='error'?'重试':'重新加载视频',function(){if(reload.current)void reload.current('reload');},status==='error'?'重试':icon('refresh')),
          h('a',{key:'download',href:dl,download:true,style:{color:'var(--dsw-alias-link-normal,#9db7ff)',textDecoration:'none'}},'下载')
        ])
      ]);
    }

    /** Cordis service dependencies (the better-sidebar registry service). */
    var inject = ["betterSidebar"];

    function apply(ctx) {
      // Registration must be wrapped in ctx.effect so the disposer returned by
      // registerFileViewer is invoked on fiber teardown (HMR / plugin disable);
      // otherwise a later re-activation throws "already registered".
      ctx.effect(function () {
        return ctx.betterSidebar.registerFileViewer({
          id: "video",
          title: "Video",
          icon: function (size) { return IconVideoOutline16(size); },
          exts: VIDEO_EXTS,
          fetchStrategy: "none",
          component: VideoView
        });
      });
    }

    module.exports = { inject: inject, apply: apply };
    return module.exports;
  }
});
