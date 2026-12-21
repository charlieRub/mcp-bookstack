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
  [/-{4,5} ?BEGIN [A-Z\d ]{0,40}PRIVATE KEY(?: BLOCK)? ?-{4,5}/, 'clave privada'], // también PGP y SSH2
  [/\bPuTTY-User-Key-File-\d/, 'clave privada'],
  [
    /\b(?:private|pre-?shared|account|shared ?access|storage)[ _-]?key["']?\s{0,5}[:=]\s{0,5}["']?(?=[A-Za-z\d+/]{0,100}\d)[A-Za-z\d+/]{40,100}={0,2}/i,
    'clave privada',
  ],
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
  // Etiquetas pegadas a otra palabra: PGPASSWORD=…, SSHPASS=…, "clientSecret": "…", dbPassword: …
  [
    new RegExp(
      `(?:\\b(?:PGPASSWORD|SSHPASS)|[a-z\\d](?:Password|Passwd|Secret|Token|ApiKey))["']?\\s{0,5}[:=]\\s{0,5}["']?${NOT_A_VARIABLE}${contains('[A-Za-z]')}${contains('\\d')}[^\\s|"'(){}]{8}`,
    ),
    'contraseña, clave o token',
  ],
  [/\bsnmp-server\s{1,5}community\s{1,5}(?=\S{0,64}[A-Za-z])(?=\S{0,64}\d)[^\s<]{6}/i, 'community SNMP'],
  [/\b(?:secret|password)\s{1,5}[05789]\s{1,5}\S{8}/i, 'contraseña en un comando'], // enable secret 9 $9$…
  [/\bsk-[A-Za-z0-9_-]{20}/, 'clave de API'],
  [/\b(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16}/, 'clave de Stripe'],
  [/\bAIza[A-Za-z0-9_-]{35}|\bGOCSPX-[A-Za-z0-9_-]{20}|\bya29\.[A-Za-z0-9_-]{20}/, 'clave de Google Cloud'],
  [/\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{20}/, 'token de Docker Hub'],
  [/\bdo[opr]_v1_[0-9a-f]{40}/, 'token de DigitalOcean'],
  [/\bAGE-SECRET-KEY-1[A-Z0-9]{40}/, 'clave privada'],
  [/\bhv[sb]\.[A-Za-z0-9_-]{20}/, 'token de Vault'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/, 'token de GitHub'],
  [/\bgl(?:pat|rt|dt|ptt|cbt|soat|ft)-[A-Za-z0-9_-]{20,}/, 'token de GitLab'],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}/, 'token de Slack'],
  [/\bA[KS]IA[0-9A-Z]{16}\b/, 'clave de AWS'],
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
      `\\b(?:contrase[nñ]as?|password|passphrase)\\b\\s*(?:[:=]\\s*|\\bes\\b\\s*)?["'\`]?${NOT_A_VARIABLE}${contains('\\d')}[A-Za-z0-9!@#$%^&*?._+-]{6,40}`,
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

// Con «@» sin codificar dentro de la contraseña también («postgres://app:p@ssw0rd@host»).
const URL_WITH_PASSWORD = /:\/\/[^\s/:@<]{0,80}:(?![$<{*])[^\s/]{4,200}@/;
// La dirección de un webhook es la credencial: quien la tiene, publica.
const WEBHOOK =
  /\bhttps:\/\/(?:[\w-]{1,60}\.webhook\.office\.com\/webhookb2\/[\w@-]{20}|(?:hooks\.slack\.com\/(?:services|workflows)|discord(?:app)?\.com\/api\/webhooks)\/[A-Z\d]{6,20}\/[\w-]{6,20}(?:\/[\w-]{16}|[\w-]{20}))/;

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

// Lo que se publica precisamente para comprobarlo no es secreto: huellas y claves públicas de SSH, e integridad (SRI).
const PUBLIC_VALUES =
  /\bSHA256:[A-Za-z\d+/]{43}=?|\bsha(?:256|384|512)-[A-Za-z\d+/]{43,88}={0,2}|\b(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d{3}|sk-[a-z\d-]{5,30}@openssh\.com)\s{1,5}AAAA[A-Za-z\d+/]{20,2000}={0,2}|\bpublic\s?key\s{0,5}=\s{0,5}[A-Za-z\d+/]{42,44}={0,2}/gi;
// Rutas relativas en minúsculas («kv/apps/web01»), como las de un gestor de secretos.
const RELATIVE_PATH = /(?<![\w/\\.:-])[a-z][a-z\d._-]{0,60}(?:\/[a-z][a-z\d._-]{0,60}){2,10}(?![\w!$%^&*?/+=@])/g;

// Letras cirílicas y griegas que se ven igual que las latinas: «Соntraseña» con C y o cirílicas.
const LOOKALIKES = new Map(
  [...'АВЕКМНОРСТУХІЈЅаеорсухіјѕԁɡΑΒΕΖΗΙΚΜΝΟΡΤΥΧο'].map((c, i) => [c, 'ABEKMHOPCTYXIJSaeopcyxijsdgABEZHIKMNOPTYXo'[i]]),
);
const LOOKALIKE = new RegExp(`[${[...LOOKALIKES.keys()].join('')}]`, 'gu');
/** El texto como se lee: sin caracteres invisibles, y con las letras de ancho completo o de otro alfabeto como latinas. */
const asRead = s =>
  stripInvisible(s)
    .normalize('NFKC')
    .replace(LOOKALIKE, c => LOOKALIKES.get(c));
// Formato que puede partir una palabra sin que se note: «Contra<b>seña</b>».
const INLINE_TAG = /<\/?(?:b|i|u|s|em|strong|span|font|mark|small|code)\b[^<>\n]{0,200}>/gi;

/** Busca secretos sin contar el formato: «**Contraseña:** `valor`» es lo mismo que «Contraseña: valor». */
export function findSecret(text) {
  text = asRead(String(text));
  if (URL_WITH_PASSWORD.test(text)) return 'enlace con usuario y contraseña';
  if (WEBHOOK.test(text)) return 'webhook';
  // Una tabla HTML se mira también por filas: ahí la etiqueta es la cabecera de la columna.
  return (
    findInText(text) ??
    (/<tr\b/i.test(text) ? findInText(htmlOutline(text)) : null) ??
    (text.search(INLINE_TAG) >= 0 ? findInText(text.replace(INLINE_TAG, '')) : null)
  );
}

function findInText(text) {
  // Se resuelven antes las entidades: «Contra&#8203;seña» también se lee «Contraseña».
  const plain = asRead(decodeHtml(text.replace(/<\/?[a-z][^>\n]{0,200}>/gi, ' ')))
    .replace(PUBLIC_VALUES, ' ')
    .replace(/[*`~]+|__/g, '')
    .replace(/https?:\/\/[^\s)?"'>]*/g, ' ') // la ruta de un enlace no es una contraseña; sus parámetros (?token=…) sí se miran
    .replace(PATHS, ' ')
    .replace(RELATIVE_PATH, ' ');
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
