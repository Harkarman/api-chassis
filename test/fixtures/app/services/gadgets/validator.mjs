export default class GadgetValidator {
  find = () => ({validateAsync: async query => ({...query, validated: true})});
}
