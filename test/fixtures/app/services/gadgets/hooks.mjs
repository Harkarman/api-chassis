const result = args => args[args.length - 2];

export default class GadgetHooks {
  after = {
    find: [(...args) => result(args).map(row => ({...row, hooked: true}))],
  };
}
