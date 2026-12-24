// STL, OBJ, PLY, 3MF and glTF in the common viewer overlay: the live reload,
// the toolbar and "Ask" come from the host, the rest is vendor/modelviewer.js.
import { mount as mountModel } from '/vendor/modelviewer.js?v=3';

export async function mount(body, ctx) {
  const handle = await mountModel(body, await ctx.bytes(), ctx.name, ctx);
  if (handle.info.note) ctx.toast(handle.info.note);
  return handle;
}
