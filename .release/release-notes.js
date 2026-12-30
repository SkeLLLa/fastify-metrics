module.exports = [
  '@semantic-release/release-notes-generator',
  {
    preset: 'conventionalcommits',
    writerOpts: {
      groupBy: 'type',
      commitGroupsSort: [
        'feat',
        'fix',
        'perf',
        'docs',
        'revert',
        'refactor',
        'chore',
      ],
      commitsSort: 'header',
    },
    presetConfig: {
      types: [
        { type: 'build', section: '🐙 CI/CD', effect: 'hidden' },
        { type: 'chore', section: '🧾 Other', effect: 'changelog' },
        { type: 'ci', section: '🐙 CI/CD', effect: 'hidden' },
        { type: 'docs', section: '📔 Docs', effect: 'changelog' },
        { type: 'example', section: '📝 Examples', effect: 'changelog' },
        { type: 'feat', section: '🚀 Features', effect: 'bump' },
        { type: 'fix', section: '🛠 Fixes', effect: 'bump' },
        { type: 'perf', section: '⏩ Performance', effect: 'bump' },
        { type: 'refactor', section: '✂️ Refactor', effect: 'bump' },
        { type: 'revert', section: '🙅‍️ Reverts', effect: 'bump' },
        { type: 'style', section: '💈 Style', effect: 'hidden' },
        { type: 'test', section: '🧪 Tests', effect: 'hidden' },
      ],
    },
  },
];
