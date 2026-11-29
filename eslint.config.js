export default [{
  ignores:['**/node_modules/**','**/*.bak'],
}, {
  files:['**/*.{js,mjs}'],
  languageOptions:{ecmaVersion:'latest'},
  rules:{
    'no-debugger':'error',
    'no-dupe-args':'error',
    'no-dupe-keys':'error',
    'no-duplicate-case':'error',
    'no-empty-pattern':'error',
    'no-fallthrough':'error',
    'no-unreachable':'error',
    'no-unsafe-finally':'error',
    'no-unsafe-negation':'error',
    'valid-typeof':'error',
    'eol-last':['error','always'],
    'no-trailing-spaces':'error',
  },
}];
