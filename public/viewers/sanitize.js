// HTML that came out of a file, made safe to put in the page.
//
// The page is the dashboard's own origin and can type into shells, so this is an
// allowlist: text structure and tables, nothing that runs, loads, styles, embeds
// or submits. DOMPurify does the parsing, in a document of its own where nothing
// loads. Links keep only web and mail addresses; pictures lose their src and get
// a data-src for the viewer to resolve (nothing is fetched from the internet
// because a file said so).
import DOMPurify from '../vendor/dompurify/purify.es.mjs';

const TAGS = ('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img input ins kbd label li main mark nav ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr center font').split(' ');
const ATTR = ('href title alt src width height align valign colspan rowspan start reversed open type checked disabled lang dir id class datetime cite scope headers span abbr data-math data-lang aria-label').split(' ');

const pure = DOMPurify(window);
pure.addHook('afterSanitizeAttributes', (n) => {
  if (n.nodeName === 'IMG') {
    const s = n.getAttribute('src');
    n.removeAttribute('src');
    if (s) n.setAttribute('data-src', s);
  }
  if (n.nodeName === 'INPUT') { if (n.getAttribute('type') !== 'checkbox') n.remove(); else n.setAttribute('disabled', ''); }
  // Only this folder's own class names: a file can't borrow the dashboard's.
  if (n.hasAttribute && n.hasAttribute('class')) {
    const c = [...n.classList].filter((x) => /^(md-(alert|alert-title|note|tip|important|warning|caution|notes)|dataframe)$/.test(x));
    if (c.length) n.setAttribute('class', c.join(' ')); else n.removeAttribute('class');
  }
  // Ids are prefixed so that a file can't shadow the dashboard's elements.
  if (n.hasAttribute && n.hasAttribute('id')) n.setAttribute('id', `doc-${n.getAttribute('id')}`);
});

export function sanitizeHtml(html) {
  return pure.sanitize(html, {
    ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ATTR, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, ALLOW_UNKNOWN_PROTOCOLS: false,
    // Relative links and #anchors are resolved by the viewer; anything else with
    // a scheme must be one of these.
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|data:image\/|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
    FORBID_TAGS: ['style', 'script', 'svg', 'math', 'form', 'button', 'iframe', 'object', 'embed', 'template', 'noscript'],
    KEEP_CONTENT: true, RETURN_DOM_FRAGMENT: true, SANITIZE_NAMED_PROPS: false,
  });
}
