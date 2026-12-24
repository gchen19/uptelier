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
    el.onloadedmetadata = resolve;
    el.onerror = () => reject(new Error('This browser can\'t play this file. Use Download.'));
    ctx.signal.addEventListener('abort', () => reject(new DOMException('closed', 'AbortError')));
    el.src = ctx.url;
    body.appendChild(el);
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
