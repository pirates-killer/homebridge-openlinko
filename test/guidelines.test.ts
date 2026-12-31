import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Homebridge's requirements (https://github.com/homebridge/plugins/blob/latest/CHECKS.md) that only need the
// files. The rest is tested by their own workflow: .github/workflows/homebridge-checks.yml
const json = (f: string) => JSON.parse(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'));
const pkg = json('package.json');

test('Homebridge requirements: package.json', () => {
  assert.ok(pkg.keywords.includes('homebridge-plugin'));
  assert.ok(pkg.keywords.includes('supports-hap'));
  assert.match(pkg.homepage, /^https:/);
  assert.match(pkg.bugs.url, /^https:/);
  assert.ok(pkg.license);
  for (const s of ['preinstall', 'install', 'postinstall']) {
    assert.equal(pkg.scripts[s], undefined);
  }
  for (const [name, version] of Object.entries(pkg.dependencies as Record<string, string>)) {
    assert.ok(!['homebridge', 'hap-nodejs', '@homebridge/hap-nodejs'].includes(name));
    assert.doesNotMatch(version, /:|\//, `${name} must come from npm`);
  }
  for (const v of [22, 24, 26]) {
    assert.match(pkg.engines.node, new RegExp(`\\^${v}\\.`));
  }
  assert.match(pkg.engines.homebridge, /\^2\./);
});

test('Homebridge requirements: settings screen', () => {
  const c = json('config.schema.json');
  assert.equal(c.pluginAlias, 'OpenLinko');
  assert.equal(c.pluginType, 'platform');
  const walk = (s: Record<string, unknown>, at: string) => {
    if ('required' in s) {
      assert.ok(Array.isArray(s.required), `${at}: "required" must be a list on the object that has the fields`);
    }
    for (const [k, v] of Object.entries((s.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      walk(v, `${at}.${k}`);
    }
  };
  walk(c.schema, 'schema');
  assert.ok(c.schema.properties.name);
});
