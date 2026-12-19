import test from 'node:test';
import assert from 'node:assert/strict';
import {queryPlan, keywords, tokenize, rerank, snippetOf, stem} from '../src/query.mjs';

test('Nunca envía signos de pregunta a BookStack (devuelven 0 resultados)', () => {
  for (const v of queryPlan('¿Cómo separo un problema de DNS de uno de rutas?')) assert(!/[¿?¡!,;]/.test(v), v);
});
test('Conserva términos técnicos: rutas, flags, IPs, guiones bajos y siglas', () => {
  assert.deepEqual(tokenize('du -x /var --max-depth=1 10.0.0.5 s_client mTLS.'), [
    'du',
    '-x',
    '/var',
    '--max-depth=1',
    '10.0.0.5',
    's_client',
    'mTLS',
  ]);
  const w = Object.fromEntries(keywords('npm dns proxy problema servidor').map(k => [k.term, k.weight]));
  assert.equal(w.npm, 2);
  assert.equal(w.dns, 2);
  assert(w.problema < 1);
});
test('Los términos del final de una pregunta larga no se pierden', () => {
  const p = queryPlan('Un equipo no llega al servicio, pero otro sí. ¿Cómo separo un problema de DNS de uno de rutas?');
  assert(p.every(v => v.includes('dns')));
  assert(p[0].includes('rutas'));
});
test('Como máximo dos llamadas por búsqueda asistida y una en exacta', () => {
  assert(queryPlan('a b c d e f g h i j k l m n o p q r s t u v w x y z').length <= 2);
  assert.deepEqual(queryPlan('¿Qué?', false), ['¿Qué?']);
  assert.equal(queryPlan('systemd').length, 1);
});
test('Sinónimos acotados es↔en', () => {
  assert(queryPlan('how do I check that a TLS certificate is about to expire').at(-1).includes('certificado'));
});
test('Stemmer ligero empareja plurales y derivados sin tocar tokens técnicos', () => {
  assert.equal(stem('rutas'), stem('ruta'));
  assert.equal(stem('restauración'), stem('restauraciones'));
  assert.equal(stem('/var'), '/var');
});
test('Extrae el extracto de preview_html sin etiquetas ni entidades', () => {
  assert.equal(snippetOf({preview_html: {content: 'Hola <strong>DNS</strong> &amp; rutas'}}), 'Hola DNS & rutas');
  assert.equal(snippetOf({}), '');
});
test('Un término repetido en muchos títulos pesa menos que uno raro (IDF del conjunto)', () => {
  const mk = (id, name, content = '') => ({
    item: {id, name, type: 'page', preview_html: {content}},
    rrf: 1 / (10 + id),
    firstRank: id,
  });
  const pool = [
    mk(1, 'Auditoría: procedimiento'),
    mk(2, 'Auditoría: comprobaciones'),
    mk(3, 'Auditoría: referencia'),
    mk(4, 'Mantenimiento de dependencias', 'npm audit con proxy corporativo'),
  ];
  assert.equal(rerank(pool, 'auditoría npm proxy')[0].item.id, 4);
});
test('Los flags nunca se envían como exclusión de BookStack (-término)', () => {
  for (const v of queryPlan('cómo uso du -x y journalctl --since=ayer'))
    for (const t of v.split(' ')) assert(!t.startsWith('-'), v);
  assert(queryPlan('journalctl --since').join(' ').includes('since'));
});
