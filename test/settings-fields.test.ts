import { describe, expect, it } from 'vitest';
import { AGENT_TABS, ALL_SETTINGS_TABS, FIELDS, SETTINGS_TABS, dirtyKeys, followLiveValue, topTabOf, toPatchValue } from '../src/ui/settings-fields';

describe('settings tabs', () => {
  it('keeps every config field the screen had before the tabs', () => {
    expect(FIELDS.map((f) => f.key).sort()).toEqual(
      [
        // Alternative agent at the limit (D144, card #424).
        'agentFallback',
        'agendaRefreshMinutes',
        'antigravityBin',
        'antigravityConcurrency',
        'antigravityEffort',
        'antigravityModel',
        'autoSplit',
        'claudeBin',
        'claudeHome',
        'classificationModel',
        'codexBin',
        'codexConcurrency',
        'codexEffort',
        'codexModel',
        'codexNetworkAccess',
        'defaultAgent',
        'defaultBaseBranch',
        'defaultEffort',
        'defaultModel',
        'defaultPermissionMode',
        'fallbackAgents',
        'heartbeatSeconds',
        'jiraBaseUrl',
        'jiraProjectKeys',
        // Slack and e-mail in the foot notice (D146, card #351).
        'mailRefreshMinutes',
        'maxConcurrency',
        'mirrorAutoMerge',
        'mirrorBaseBranch',
        'mirrorBlockTerms',
        'mirrorExclude',
        'mirrorGhUser',
        'mirrorRepoPath',
        // OpenRouter and Ollama (D143, card #424).
        'ollamaConcurrency',
        'ollamaModel',
        'ollamaUrl',
        'openrouterConcurrency',
        'openrouterFastModel',
        'openrouterModel',
        'prPolicy',
        'protectedBranches',
        'resumeMode',
        // Plugins of the runs (D128, card #231).
        'runPlugins',
        'selfUpdate',
        'selfUpdateAuthors',
        'selfUpdateSource',
        'slackRefreshMinutes',
        'tokenWeightCacheRead',
        'tokenWeightCacheWrite',
        'tokenWeightInput',
        'tokenWeightOutput',
        'transcriptRetentionDays',
        'userProfile',
        'workspaceDir',
        'worktreeRoot',
      ].sort(),
    );
  });

  it('puts each field on a tab that exists, once', () => {
    for (const f of FIELDS) expect(ALL_SETTINGS_TABS).toContain(f.tab);
    expect(new Set(FIELDS.map((f) => f.key)).size).toBe(FIELDS.length);
    expect(new Set(ALL_SETTINGS_TABS).size).toBe(ALL_SETTINGS_TABS.length);
    // Every page has at least one field, so no page opens empty.
    for (const tab of ALL_SETTINGS_TABS) expect(FIELDS.some((f) => f.tab === tab), tab).toBe(true);
  });

  it('groups every agent in one "Agentes" folder (card #424)', () => {
    expect(SETTINGS_TABS.map((t) => t.id)).toEqual(['runs', 'organization', 'git', 'agents']);
    expect(AGENT_TABS.map((t) => t.id)).toEqual(['agents', 'claude', 'antigravity', 'codex', 'openrouter', 'ollama']);
    for (const a of AGENT_TABS) expect(topTabOf(a.id)).toBe('agents');
    for (const top of ['runs', 'organization', 'git'] as const) expect(topTabOf(top)).toBe(top);
    // The old top tabs of the agents are pages inside the folder now: a stored choice still opens there.
    for (const old of ['claude', 'antigravity', 'codex']) expect(ALL_SETTINGS_TABS).toContain(old);
  });

  it('keeps model, effort and permission mode on the Claude Code tab (card #43 review)', () => {
    const tabOf = (key: string) => FIELDS.find((f) => f.key === key)?.tab;
    expect(tabOf('defaultModel')).toBe('claude');
    expect(tabOf('defaultEffort')).toBe('claude');
    expect(tabOf('defaultPermissionMode')).toBe('claude');
  });

  it('puts the limits, the default agent and the alternative agent on Agentes → Geral, and each agent on its page (D93, card #424)', () => {
    const tabOf = (key: string) => FIELDS.find((f) => f.key === key)?.tab;
    const general = FIELDS.filter((f) => f.tab === 'agents').map((f) => f.key);
    // The concurrency limits come first, one per agent (D99, D125, D143), then the default agent and the swap (D144).
    expect(general).toEqual([
      'maxConcurrency',
      'antigravityConcurrency',
      'codexConcurrency',
      'openrouterConcurrency',
      'ollamaConcurrency',
      'defaultAgent',
      'agentFallback',
      'fallbackAgents',
    ]);
    expect(FIELDS.some((f) => f.tab === 'runs' && /Concurrency|defaultAgent/.test(f.key))).toBe(false);
    for (const key of ['antigravityModel', 'antigravityEffort', 'antigravityBin']) expect(tabOf(key)).toBe('antigravity');
    for (const key of ['codexModel', 'codexEffort', 'codexBin', 'codexNetworkAccess']) expect(tabOf(key)).toBe('codex');
    for (const key of ['openrouterModel', 'openrouterFastModel']) expect(tabOf(key)).toBe('openrouter');
    for (const key of ['ollamaUrl', 'ollamaModel']) expect(tabOf(key)).toBe('ollama');
  });
});

describe('dirtyKeys', () => {
  const config = { maxConcurrency: 4, autoSplit: true, workspaceDir: null, userProfile: 'PM' };

  it('sees no change when an input hands back the same number as text', () => {
    expect(dirtyKeys(config, { ...config, maxConcurrency: '4' })).toEqual([]);
  });

  it('treats null and an empty field as the same value', () => {
    expect(dirtyKeys(config, { ...config, workspaceDir: '' })).toEqual([]);
  });

  it('lists the fields that changed', () => {
    expect(dirtyKeys(config, { ...config, maxConcurrency: '6', userProfile: 'PM sênior' }).sort()).toEqual(['maxConcurrency', 'userProfile']);
  });

  it('has nothing to compare before the config loads', () => {
    expect(dirtyKeys(null, { maxConcurrency: 6 })).toEqual([]);
  });
});

describe('toPatchValue', () => {
  const field = (key: string) => FIELDS.find((f) => f.key === key)!;

  it('sends numbers, booleans and null for the folders that fall back to a default', () => {
    expect(toPatchValue(field('heartbeatSeconds'), '6')).toBe(6);
    // Simultaneous runs is a select since card #53 ("auto" or a number as text); the server parses it.
    expect(toPatchValue(field('maxConcurrency'), 'auto')).toBe('auto');
    expect(toPatchValue(field('maxConcurrency'), '6')).toBe('6');
    expect(toPatchValue(field('autoSplit'), 1)).toBe(true);
    expect(toPatchValue(field('workspaceDir'), '')).toBeNull();
    expect(toPatchValue(field('worktreeRoot'), '')).toBeNull();
    expect(toPatchValue(field('defaultBaseBranch'), '')).toBe('');
  });
});

describe('simultaneous runs in Settings (D83)', () => {
  const field = FIELDS.find((f) => f.key === 'maxConcurrency')!;

  it('offers the same choices as the header selector: auto, 0, 1, 2, 4, 8 and ∞', () => {
    expect(field.options).toEqual(['auto', '0', '1', '2', '4', '8', 'unlimited']);
    expect(field.optionLabels?.unlimited).toMatch(/^∞/);
  });

  it('follows a change made in the header, and keeps an edit of its own', () => {
    const config = { maxConcurrency: 4, autoSplit: true };
    expect(followLiveValue('maxConcurrency', config, config, '4')).toBeNull();
    const clean = followLiveValue('maxConcurrency', config, { ...config }, 'unlimited')!;
    expect(clean.config.maxConcurrency).toBe('unlimited');
    expect(clean.draft.maxConcurrency).toBe('unlimited');
    expect(dirtyKeys(clean.config, clean.draft)).toEqual([]);
    const edited = followLiveValue('maxConcurrency', config, { ...config, maxConcurrency: '8' }, '0')!;
    expect(edited.config.maxConcurrency).toBe('0');
    expect(edited.draft.maxConcurrency).toBe('8');
  });
});
