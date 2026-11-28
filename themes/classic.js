// The 2.0 default: both quota pools (G = Gemini, 3P = Claude/GPT) on one line.
export default {
  separator: '\x1b[2m | \x1b[0m',
  segments: ['model', 'cwd_branch', 'context', 'quota_gemini', 'quota_3p', 'version'],
};
