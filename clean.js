// Plain-ASCII text for the exported files, so that Pro Tools, DaVinci, Excel, mail and
// WhatsApp all read them the same way: accents removed (é → e, ñ → n), typographic quotes,
// dashes and ellipses replaced, emoji and other symbols dropped, line breaks and tabs turned
// into spaces.

const MAP = {
  'œ': 'oe', 'Œ': 'OE', 'æ': 'ae', 'Æ': 'AE', 'ß': 'ss', 'ø': 'o', 'Ø': 'O', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D',
  'þ': 'th', 'Þ': 'TH', 'ð': 'd', 'Ð': 'D', 'ı': 'i',
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", '`': "'", '´': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"', '«': '"', '»': '"', '‹': "'", '›': "'",
  '–': '-', '—': '-', '‒': '-', '―': '-', '−': '-', '‐': '-', '‑': '-',
  '…': '...', '•': '-', '·': '-', '×': 'x', '÷': '/', '°': ' deg', '€': 'EUR', '£': 'GBP', '©': '(c)', '®': '(R)', '™': 'TM',
  '½': '1/2', '¼': '1/4', '¾': '3/4', '²': '2', '³': '3', 'º': 'o', 'ª': 'a',
  ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ',
};

export function ascii(text) {
  let s = String(text ?? '').normalize('NFC');
  s = s.replace(/[^\x00-\x7f]/g, (c) => MAP[c] ?? c);
  s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); // é → e, ñ → n
  s = s.replace(/[¡¿]/g, '');
  s = s.replace(/[\t\r\n]+/g, ' ');
  s = s.replace(/[^\x20-\x7e]/g, ''); // anything left that is not plain ASCII
  return s.replace(/ {2,}/g, ' ').trim();
}

// For file names: letters, digits, - and _ only.
export function fileSafe(text) {
  return ascii(text).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
}
