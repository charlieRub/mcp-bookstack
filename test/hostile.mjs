// Ningún texto, por raro que sea, puede dejar el servidor sin atender a los demás (ReDoS y costes cuadráticos).
// Cada función que recibe texto ajeno se prueba con 100 KB de piezas repetidas.
import test from 'node:test';
import assert from 'node:assert/strict';
import {WriteService} from '../src/write.mjs';
import {findSecret} from '../src/secrets.mjs';
import {analyzeChange, normalizeLineBreaks, cleanHeading} from '../src/markdown-edit.mjs';
import {
  activeHtml,
  hasHiddenText,
  sanitizeForModel,
  fold,
  foldTitle,
  decodeHtml,
  htmlToLine,
  htmlToText,
  listHeadings,
} from '../src/text.mjs';
import {sectionsOf, tokens, extractIdentifiers, extractKeyTerms} from '../src/search-index.mjs';
import {queryPlan, tokenize, keywords} from '../src/query.mjs';
import {extractImages} from '../src/images.mjs';
import {pageSlice, matchTerms, matchingLines} from '../src/service.mjs';
import {config} from './helpers.mjs';

const TAM = 100_000,
  LIMITE_MS = 1000; // lo normal son milisegundos; los fallos corregidos tardaban de 8 a 56 segundos
const PIEZAS = [
  'clave:',
  'pass(',
  'pass=',
  'contraseña ',
  'admin:',
  'sa/',
  'mysql ',
  'net user a ',
  '://a:',
  'a:b@',
  '-eyJaaaaaaaaaa',
  'Aa1!',
  'A1',
  'a?',
  '.',
  '?',
  '-',
  '_',
  ' ',
  '\t',
  '\n',
  '\r',
  '\\',
  '/',
  '|',
  '| a ',
  '| clave ',
  '|-',
  '# ',
  '#',
  '`',
  '```\n',
  '![](',
  '![](a "',
  '<img ',
  '~~~\n',
  '*',
  '**a',
  '[',
  '[a](',
  '![',
  '![a](',
  '(',
  '{{',
  '<',
  '<a',
  '<a ',
  '<!--',
  '</',
  '<img src="',
  '<h2>',
  '<a "',
  '<a x="`" ',
  '<p style="display:',
  'a `b` ',
  '&#0',
  '<table><tr><td>',
  '<p>',
  '&',
  '&lt;',
  '&#',
  '«',
  '1.',
  '1. a\n',
  '- a\n',
  '> ',
  'a-',
  'a.b',
  'SRV-01 ',
  '10.0.',
  'á',
  'á',
  'ñ',
  '😀',
  '\u200b',
  '\0',
];
const textos = PIEZAS.flatMap(p => {
  const r = p.repeat(Math.ceil(TAM / p.length)).slice(0, TAM);
  return [
    [p, r],
    [p + ' …x', r + 'x'],
    [p + ' en líneas', (p.repeat(5) + '\n').repeat(TAM / (5 * p.length + 1))],
  ];
});
const FUNCIONES = {
  findSecret,
  activeHtml: t => activeHtml(t.split('\n')),
  activeHtmlVisual: t => activeHtml([t], {html: true}),
  hasHiddenText,
  sanitizeForModel,
  normalizeLineBreaks,
  cleanHeading,
  fold,
  foldTitulo: foldTitle,
  decodeHtml,
  htmlEnLinea: htmlToLine,
  tokens,
  extractIdentifiers,
  extractKeyTerms,
  queryPlan,
  tokenize,
  keywords,
  matchTerms,
  htmlATexto: t => htmlToText(t, {markHeadings: true}),
  markHeadings: t => listHeadings(t.split('\n')),
  analizarCambio: t => analyzeChange(t, t + '\nfin'),
  sectionsOf: t => sectionsOf({id: 1, name: 'x', markdown: t}),
  sectionsOfHtml: t => sectionsOf({id: 1, name: 'x', markdown: '', html: t}),
  extractImages: t => extractImages(t, 'https://wiki.test', 'https://wiki.test'),
  pageSlice: t => pageSlice(t, 0, 20000),
  matchingLines: t => matchingLines(t, ['clave', 'a']),
};
for (const [nombre, f] of Object.entries(FUNCIONES))
  test(`Texto hostil: ${nombre}`, () => {
    for (const [pieza, t] of textos) {
      const i = performance.now();
      try {
        f(t);
      } catch (e) {
        assert.equal(e.name, 'AppError', `${JSON.stringify(pieza)}: ${e.stack}`);
      }
      const ms = performance.now() - i;
      if (process.env.VER && ms > 60) console.log(nombre, Math.round(ms), JSON.stringify(pieza));
      assert.ok(ms < LIMITE_MS, `${nombre} tarda ${Math.round(ms)} ms con ${JSON.stringify(pieza)}`);
    }
  });

const pagina = md => ({
  get: async r =>
    r === 'pages/5'
      ? {id: 5, name: 'P', book_id: 7, revision_count: 1, markdown: md, tags: []}
      : r === 'books/7'
        ? {id: 7, name: 'L'}
        : {data: []},
});
const cfg = config('https://wiki.test', {write_enabled: true, write_books: [7]});
const NORMAL = '## S\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
test('Texto hostil: proponer un cambio, en el contenido nuevo o en la página que ya existía', async () => {
  for (const [pieza, t] of textos)
    for (const [md, op] of [
      [NORMAL, {op: 'append_to_section', heading: 'S', markdown: t}],
      [NORMAL, {op: 'replace_text', find: '| 1 | 2 |', replace: t}],
      [NORMAL + t, {op: 'add_table_row', heading: 'S', row: ['3', '4']}],
      [NORMAL + t, {op: 'replace_section', heading: 'S', markdown: 'nuevo'}],
    ]) {
      const i = performance.now();
      await new WriteService(pagina(md), cfg)
        .proposeUpdate({page_id: 5, operations: [op]})
        .catch(e => assert.equal(e.name, 'AppError', `${JSON.stringify(pieza)}: ${e.stack}`));
      const ms = performance.now() - i;
      assert.ok(ms < LIMITE_MS, `${op.op} tarda ${Math.round(ms)} ms con ${JSON.stringify(pieza)}`);
    }
});
