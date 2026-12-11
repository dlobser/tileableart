// File saving shared by PNG capture, OBJ export and preset JSON.
//
// Long jobs call pickSaveTarget() first, inside the button's click handler while user
// activation is still valid (File System Access API where available), then saveBlob()
// when the work is done. Without a file handle the blob is downloaded through an anchor
// that is attached to the document; its object URL is kept until the next save of the same
// kind replaces it, so "Download again" / "Open in new tab" links stay valid.
import { h } from './ui.js';

export const CANCELLED = 'cancelled';
const urls = {};   // kind -> object URL currently offered for that kind

// -> FileSystemFileHandle | null (no picker: use the anchor fallback) | CANCELLED (user cancelled)
export async function pickSaveTarget(name, description, mime, ext, enabled = true) {
  if (!enabled || typeof window.showSaveFilePicker !== 'function') return null;
  try {
    return await window.showSaveFilePicker({ suggestedName: name, types: [{ description, accept: { [mime]: [ext] } }] });
  } catch (e) {
    if (e && e.name === 'AbortError') return CANCELLED;
    console.warn('showSaveFilePicker unavailable, falling back to a download link:', e && e.message);
    return null;
  }
}

// -> { how: 'file' } when written to the handle, else { how: 'download', url, name }
export async function saveBlob(blob, name, kind, handle = null) {
  if (handle && handle !== CANCELLED) {
    try {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      return { how: 'file', name: handle.name || name };
    } catch (e) {
      console.warn('Writing the chosen file failed, falling back to a download:', e && e.message);
    }
  }
  if (urls[kind]) URL.revokeObjectURL(urls[kind]);
  const url = urls[kind] = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, style: 'display:none' });
  document.body.append(a);
  a.click();
  a.remove();
  return { how: 'download', url, name };
}

// status links for a finished save (genuine user clicks always work, even if the
// automatic download was blocked)
export function saveLinks(container, res, openInTab = false) {
  container.innerHTML = '';
  if (!res || res.how !== 'download') return;
  container.append(h('a', { href: res.url, download: res.name }, 'Download again'));
  if (openInTab) container.append(' · ', h('a', { href: res.url, target: '_blank', rel: 'noopener' }, 'Open in new tab'));
}
