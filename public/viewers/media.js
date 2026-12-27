// Video and audio, streamed from the machine by byte range.
const AUDIO = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac']);

export async function mount(body, ctx) {
  const el = document.createElement(AUDIO.has(ctx.ext) ? 'audio' : 'video');
  el.controls = true;
  el.playsInline = true;
  el.preload = 'metadata';
  el.style.cssText = 'position:absolute;inset:0;margin:auto;max-width:100%;max-height:100%;'
    + (el.tagName === 'AUDIO' ? 'width:min(480px,92%)' : 'width:100%;height:100%;background:#000');
  await new Promise((resolve, reject) => {
    // It waits for ever when nothing comes; any sign of life starts this anew.
    let timer = 0;
    const wait = () => { clearTimeout(timer); timer = setTimeout(late, HearthFetch.LIMITS.stall); };
    const late = () => {
      // Some browsers load nothing before Play is pressed: that is no fault.
      if (el.networkState === el.NETWORK_IDLE) resolve();
      else reject(Object.assign(new Error('Nothing of this file has arrived. The connection may be slow or gone.'), { again: true }));
    };
    wait();
    el.onprogress = wait;
    el.onloadedmetadata = () => { clearTimeout(timer); el.onprogress = null; resolve(); };
    el.onerror = () => reject(new Error('This browser can\'t play this file. Use Download.'));
    ctx.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('closed', 'AbortError')); });
    el.src = ctx.url;
    body.appendChild(el);
  }).catch((e) => {
    // Let go of the request, or the next try would wait for the same one.
    el.onerror = null;
    el.removeAttribute('src');
    el.load();
    throw e;
  });
  el.onerror = null;
  if (ctx.state && ctx.state.t < el.duration) el.currentTime = ctx.state.t;
  return {
    dispose() { el.pause(); el.removeAttribute('src'); el.load(); el.remove(); },
    state: () => ({ t: el.currentTime }),
    context: () => `at ${el.currentTime.toFixed(1)} s`,
    snapshot: el.tagName !== 'VIDEO' ? undefined : async () => {
      const c = document.createElement('canvas');
      c.width = el.videoWidth; c.height = el.videoHeight;
      c.getContext('2d').drawImage(el, 0, 0);
      return new Promise((res) => c.toBlob(res, 'image/png'));
    },
  };
}
