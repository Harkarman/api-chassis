// A folder whose index is a defineService() bundle. Its validator isn't in
// the bundle, so it comes from validator.mjs next to it.
import {defineService} from 'api-chassis';
import GadgetHooks from './hooks.mjs';

class Gadgets {
  async find(query) {
    return [{query}];
  }
}

export default defineService({service: Gadgets, hooks: GadgetHooks});
