// The Express fixture services as explicit bundles, the way Lambda handlers
// import them.
import {defineService} from 'api-chassis';
import Boom from '../app/services/boom/service.mjs';
import BoomHooks from '../app/services/boom/hooks.mjs';
import Members from '../app/services/members/service.mjs';
import MembersHooks from '../app/services/members/hooks.mjs';
import Widgets from '../app/services/widgets/service.mjs';
import model from '../app/services/widgets/model.mjs';
import WidgetHooks from '../app/services/widgets/hooks.mjs';
import WidgetValidator from '../app/services/widgets/validator.mjs';

export {default as Open} from '../app/services/open/service.mjs';
export {default as Secure} from '../app/services/secure/service.mjs';
export {createDatabase} from '../app/schema.mjs';

export const widgets = defineService({
  name: 'widgets',
  service: Widgets,
  model,
  validator: WidgetValidator,
  hooks: WidgetHooks,
});

export const boom = defineService({
  name: 'boom',
  service: Boom,
  hooks: BoomHooks,
});

export const members = defineService({
  name: 'members',
  service: Members,
  hooks: MembersHooks,
});
