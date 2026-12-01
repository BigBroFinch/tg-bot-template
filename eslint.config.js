import antfu from '@antfu/eslint-config'

export default antfu({
  test: false, // The test suite uses Node's built-in runner.
}, {
  files: ['pnpm-workspace.yaml'],
  rules: { 'pnpm/yaml-enforce-settings': 'off' },
})
