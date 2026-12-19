import test from 'node:test';
import assert from 'node:assert/strict';
import {matchTerms, matchingLines} from '../src/service.mjs';
const MD = `# Copias con Veeam\n\n| Trabajo | Qué copia | Horario | Puntos |\n|---|---|---|---|\n| JOB-FICHEROS | FS-01 | Diario 21:00 | 14 |\n| JOB-SQL | SQL-01 | Diario 00:30 | 30 |\n\n## Restaurar un fichero\n\n1. Restore guest files.`;
test('Búsqueda: devuelve las líneas que contienen los términos', () => {
  const t = matchTerms('¿a qué hora corre el backup del SQL y cuántos puntos guarda?');
  assert.ok(t.includes('sql') && !t.includes('que'));
  const l = matchingLines(MD, t);
  assert.ok(
    l.some(x => /JOB-SQL .*00:30/.test(x)),
    l.join(' / '),
  );
  assert.ok(
    matchingLines(MD, matchTerms('restaurar un fichero')).some(x => /Restaurar un fichero/.test(x)),
    'raíz común: restaurar ~ restaurar, fichero',
  );
  assert.deepEqual(matchingLines(MD, matchTerms('licencia vmware')), []);
});
