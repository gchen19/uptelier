// The few JSZip calls docx-preview makes, over this project's own zip reader
// (which has the limits against zip bombs).
import { openZip } from '../../viewers/ooxml.js';

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', webp: 'image/webp' };
export default {
  async loadAsync(input) {
    const zip = input && input.names ? input : openZip(input, 'Word document');
    const files = Object.create(null);
    for (const n of zip.names) {
      files[n] = {
        async async(type) {
          if (type === 'string') return zip.text(n);
          const drawn = type === 'blob' && zip.blob && await zip.blob(n); // a chart (viewers/doc-charts.js)
          if (drawn) return drawn;
          const b = zip.bytes(n);
          return type === 'blob' ? new Blob([b], { type: MIME[n.split('.').pop().toLowerCase()] || '' }) : b;
        },
      };
    }
    return { files };
  },
};
