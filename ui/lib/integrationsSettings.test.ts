import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSettingsRouteTarget } from './settingsRoute.ts';
import { isTenantOperatorPage } from './tenantOperatorPages.ts';
test('integration settings and credentials use the settings navigation',()=>{
  assert.equal(resolveSettingsRouteTarget('integrations'),'/settings/integrations');
  assert.equal(resolveSettingsRouteTarget(null,'#integrations'),'/settings/integrations');
  assert.ok(isTenantOperatorPage('/settings/integrations/123'));
  assert.equal(isTenantOperatorPage('/settings/integrations-invalid'),false);
});
