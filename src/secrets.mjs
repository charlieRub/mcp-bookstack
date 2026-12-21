import {decodeHtml, stripInvisible} from './text.mjs';
import {htmlOutline} from './html-edit.mjs';
import {columns, isSeparator, isTableLine} from './markdown-edit.mjs';

// Patrones de secretos: si el texto nuevo los contiene, no se propone el cambio.
const SECRET_LABELS =
  'contrase[nñ]as?|password|passwd|passphrase|pwd|pass|claves?|secret|secreto|token|api[ _-]?key|credenciales|credencial|pin';
// También dentro de DB_PASSWORD. Una clave pública o primaria no es secreta.
const SECRET_LABEL = new RegExp(
  `(?<![a-zñ])(?:${SECRET_LABELS})(?![a-zñ])(?!\\s(?:p[uú]blica|primaria|for[aá]nea|del? registro)s?\\b)`,
  'i',
);
const NOT_A_VARIABLE = `(?!["']?(?:\\$[({]|\\$[A-Z_]{3,20}|<))`; // las variables y los <ejemplos> no son secretos
// Todas las repeticiones tienen tope: sin él, un texto preparado («clave:clave:clave:…») bloquearía el servidor.
const contains = charClass => `(?=[^\\s|]{0,64}${charClass})`; // la palabra contiene…
const STRONG_PASSWORD = `${contains('[A-Za-z]')}${contains('\\d')}${contains('[!@#$%^&*?]')}[^\\s|]{8}`; // letras, cifras y símbolos
const SECRETS = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/, 'clave privada'],
  [
    new RegExp(`${SECRET_LABEL.source}\\s{0,20}[:=]\\s{0,20}${NOT_A_VARIABLE}(?=\\S{0,64}[\\d!@#$%^&*?])\\S{6}`, 'i'),
    'contraseña, clave o token',
  ],
  [
    new RegExp(
      `${SECRET_LABEL.source}[^\\n]{0,40}?(?:[:=|]|\\bes\\b)\\s{0,20}${NOT_A_VARIABLE}${contains('[A-Za-z]')}${contains('[\\d!@#$%^&*?]')}[^\\s|]{8}`,
      'i',
    ),
    'contraseña',
  ],
  [
    new RegExp(`${SECRET_LABEL.source}[^\\n]{0,60}?[/:("'→>)]\\s{0,20}${NOT_A_VARIABLE}${STRONG_PASSWORD}`, 'i'),
    'contraseña',
  ],
  [
    new RegExp(`\\b(?:admin|administrador|administrator|root|sa)\\s{0,20}[:/]\\s{0,20}${STRONG_PASSWORD}`, 'i'),
    'usuario y contraseña',
  ],
  [/\b(?:mysql|mysqldump|mariadb)\b[^\n]{0,200}\s-p(?![$<"'])(?=\S{0,128}\d)\S{6}/, 'contraseña en un comando'],
  [/\bsshpass\s{1,20}-p\s{0,20}(?!["']?[$<])\S{4}/, 'contraseña en un comando'],
  [/\bnet\s{1,20}user\s{1,20}\S{1,60}\s{1,20}(?![/*<$"]|\S{0,128}[%$]\w)\S{6}/i, 'contraseña en un comando'],
  [/\b(?:secret|password)\s{1,5}[05789]\s{1,5}\S{8}/i, 'contraseña en un comando'], // enable secret 9 $9$…
  [/\bsk-[A-Za-z0-9_-]{20}/, 'clave de API'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/, 'token de GitHub'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'token de GitLab'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'token de Slack'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'clave de AWS'],
  [/\beyJ[A-Za-z0-9_-]{10,500}\.eyJ[A-Za-z0-9_-]{10}/, 'token JWT'],
  [
    /\b[Aa]uthorization["']?\s{0,5}[:=]\s{0,5}["']?[Bb]asic\s{1,5}(?=[a-z\d+/]{0,200}[A-Z])[A-Za-z\d+/]{12,}/,
    'cabecera de autenticación',
  ],
  [
    /\bcurl\b[^\n]{0,300}\s(?:-u|--user)[ =]{1,5}["']?(?![$<{])[^\s:"'$<]{1,80}:(?!["'$<{])(?=[^\s"']{0,64}\d)[^\s"']{4}/,
    'contraseña en un comando',
  ],
  [/\b(?:Bearer|Token)\s+[A-Za-z0-9._:-]{20,}/, 'cabecera de autenticación'],
  // Casos débiles que también se escriben en documentación real: valor con cifras sin símbolos, PIN numérico,
  // credenciales de usuario root/admin y community SNMP. Se exige un token pegado a la etiqueta para no confundir prosa.
  [
    new RegExp(
      `\\b(?:contrase[nñ]as?|password|passphrase)\\b\\s*(?:[:=]\\s*|\\bes\\b\\s*)?["'\`]?${contains('\\d')}[A-Za-z0-9!@#$%^&*?._+-]{6,40}`,
      'i',
    ),
    'contraseña',
  ],
  [
    new RegExp(
      `\\b(?:clave|contrase[nñ]a)\\b[^\\n]{0,40}?(?:wifi|wlan|ssid|invitad[oa]s?|guest)[^\\n]{0,20}?[:=]\\s*["'\`]?[A-Za-z][A-Za-z0-9._!@#$%^&*?+-]{5,40}["'\`]?(?=[ \\t]*(?:$|[.,;)\\n]))`,
      'im',
    ),
    'contraseña de wifi',
  ],
  [new RegExp(`\\bpin\\b[^\\n]{0,40}?(?:[:=]|\\bes\\b)[ \\t]*["'\`]?(\\d{4,8})\\b`, 'i'), 'PIN'],
  [
    new RegExp(
      `\\b(?:root|admin|administrador|administrator|sa)\\b\\s*[:/]\\s*["'\`]?(?=[^\\s|@]{0,64}[A-Za-z])(?=[^\\s|@]{0,64}\\d)[^\\s|@]{6,40}`,
      'i',
    ),
    'usuario y contraseña',
  ],
  [
    new RegExp(
      `\\bcommunity\\b[^\\n]{0,20}?[:=]\\s*["'\`]?(?=[^\\s|]{0,64}[A-Za-z])(?=[^\\s|]{0,64}\\d)[^\\s|]{6,40}`,
      'i',
    ),
    'community SNMP',
  ],
];

const LOOKS_LIKE_PASSWORD = /^(?=.*[A-Za-z])(?=.*[\d!@#$%^&*?])\S{6,}$/;

/** Valores bajo una columna «Contraseña», «Token»…: en una tabla, la etiqueta no está junto al dato. */
function secretInTable(text) {
  let secretColumns = [],
    inTable = false; // tabla sin tuberías exteriores: la delata su separador
  const lines = text.split('\n');
  for (const [n, l] of lines.entries()) {
    inTable = l.includes('|') && (inTable || isSeparator(lines[n + 1] ?? ''));
    if (!isTableLine(l) && !inTable) {
      secretColumns = [];
      continue;
    }
    const cs = columns(l);
    if (secretColumns.some(i => LOOKS_LIKE_PASSWORD.test(cs[i] ?? '') && !/^https?:/i.test(cs[i]))) return true;
    if (!secretColumns.length) secretColumns = cs.flatMap((c, i) => (SECRET_LABEL.test(c) ? [i] : []));
  }
  return false;
}

const URL_WITH_PASSWORD = /:\/\/[^\s/:@<]{0,80}:(?![$<{*])[^\s/@]{4,200}@/;

/** Contraseña sin etiqueta: una palabra de 8 a 64 que mezcla minúsculas, mayúsculas, cifras y símbolos. */
function unlabeledPassword(text) {
  return text
    .split(/[\s|"'()«»,;:]+/)
    .filter(p => p.length >= 8 && p.length <= 70)
    .map(p => p.replace(/[.?]+$/, ''))
    .some(
      p =>
        /^[\w!@#$%^&*?+-]{8,64}$/.test(p) &&
        /[a-z]/.test(p) &&
        /[A-Z]/.test(p) &&
        /\d/.test(p) &&
        /[!@#$%^&*?]/.test(p) &&
        !/^[$%]/.test(p) && // variables: $Servidor1, %Ruta1%
        !/^[\w-]+@[A-Z\d-]+$/.test(p),
    ); // usuario@EQUIPO-01
}

// Dónde está una clave no es la clave: rutas de Unix y Windows y claves del registro («Clave: HKLM\\SYSTEM\\…\\W32Time»).
// Una ruta con símbolos de contraseña (!, $, %…) no se descarta.
const PATHS =
  /(?<![\w/\\])(?:~?(?:\/[\w.@+-]{1,100}){2,15}\/?|(?:HK(?:LM|CU|CR|U|CC)|HKEY_[A-Z_]{4,20}|[A-Za-z]):?(?:\\[\w.@+-]{1,100}(?: [A-Z][\w.]{1,20})?){1,20}\\?)(?![\w!$%^&*?])/g;

/** Busca secretos sin contar el formato: «**Contraseña:** `valor`» es lo mismo que «Contraseña: valor». */
export function findSecret(text) {
  // NFKC: «Ｐａｓｓｗｏｒｄ：» en ancho completo se lee igual que «Password:».
  text = stripInvisible(String(text)).normalize('NFKC');
  if (URL_WITH_PASSWORD.test(text)) return 'enlace con usuario y contraseña';
  // Una tabla HTML se mira también por filas: ahí la etiqueta es la cabecera de la columna.
  return findInText(text) ?? (/<tr\b/i.test(text) ? findInText(htmlOutline(text)) : null);
}

function findInText(text) {
  const plain = decodeHtml(text.replace(/<\/?[a-z][^>\n]{0,200}>/gi, ' '))
    .replace(/[*`~]+|__/g, '')
    .replace(/https?:\/\/[^\s)?"'>]*/g, ' ') // la ruta de un enlace no es una contraseña; sus parámetros (?token=…) sí se miran
    .replace(PATHS, ' ');
  return (
    matchSecretPattern(plain) ??
    (secretInTable(plain)
      ? 'contraseña, clave o token'
      : unlabeledPassword(plain)
        ? 'texto que parece una contraseña'
        : null)
  );
}

function matchSecretPattern(text) {
  for (const [re, what] of SECRETS) if (re.test(text)) return what;
  for (const m of text.match(/[A-Za-z0-9+/_-]{32,}={0,2}/g) ?? []) {
    if (!/^[0-9a-f]+$/i.test(m) && /[A-Z]/.test(m) && /[a-z]/.test(m) && /\d/.test(m) && !/[/_-]{1}.*[/_-]/.test(m)) {
      return 'cadena larga que parece un secreto';
    }
  }
  return null;
}
