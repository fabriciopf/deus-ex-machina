import { AGENTS, AGENT_LABELS, ANTIGRAVITY_CONCURRENCY_PRESETS, ANTIGRAVITY_EFFORT_LEVELS, ANTIGRAVITY_MODEL_OPTIONS, CODEX_EFFORT_LEVELS, CODEX_CONCURRENCY_PRESETS, CODEX_MODEL_OPTIONS, OPENROUTER_MODEL_OPTIONS, AUTO_CONCURRENCY, CONCURRENCY_PRESETS, SELF_UPDATE_MODES, EFFORT_LABELS, EFFORT_LEVELS, MODEL_OPTIONS, RESUME_MODES, UNLIMITED_CONCURRENCY } from '../shared/domain';
import { t, type MessageKey } from './i18n';

export type Config = Record<string, any>;

/**
 * Settings tabs. The agents live in one folder, "Agentes" (card #424): its "Geral" page ('agents') and
 * one page per agent. SETTINGS_TABS is the top row; AGENT_TABS the row inside the folder.
 */
export type SettingsTab = 'runs' | 'organization' | 'git' | 'agents' | 'claude' | 'antigravity' | 'codex' | 'openrouter' | 'ollama';
export type TopSettingsTab = 'runs' | 'organization' | 'git' | 'agents';

// Labels and hints are getters, read at render time, so they follow the UI language (D90).
const tab = <T extends SettingsTab>(id: T) => ({
  id,
  get label() {
    return t(`settings.tab.${id}` as MessageKey);
  },
});

export const SETTINGS_TABS: { id: TopSettingsTab; label: string }[] = [tab('runs'), tab('organization'), tab('git'), tab('agents')];

const agentTab = (id: SettingsTab) => ({
  id,
  get label() {
    return t(`settings.agentTab.${id}` as MessageKey);
  },
});

/** The pages inside the "Agentes" folder: what all agents share first, then one per agent. */
export const AGENT_TABS: { id: SettingsTab; label: string }[] = [agentTab('agents'), agentTab('claude'), agentTab('antigravity'), agentTab('codex'), agentTab('openrouter'), agentTab('ollama')];

/** Every page a field or a stored choice can name. */
export const ALL_SETTINGS_TABS: SettingsTab[] = ['runs', 'organization', 'git', ...AGENT_TABS.map((a) => a.id)];

/** The top tab a page sits under: an agent's page is inside "Agentes". */
export function topTabOf(tab: SettingsTab): TopSettingsTab {
  return tab === 'runs' || tab === 'organization' || tab === 'git' ? tab : 'agents';
}

export interface Field {
  key: string;
  tab: SettingsTab;
  label: string;
  type: 'number' | 'text' | 'select' | 'boolean' | 'textarea';
  options?: string[];
  optionLabels?: Record<string, string>;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
  /** An empty value is saved as null (the server falls back to its own default). */
  emptyIsNull?: boolean;
}

/** A field whose label (settings.f.<key>) and hint (settings.h.<key>, when hasHint) come from the messages. */
function field(def: Omit<Field, 'label' | 'hint' | 'optionLabels'> & { hasHint?: boolean; optionLabels?: () => Record<string, string> }): Field {
  const { hasHint, optionLabels, ...rest } = def;
  return {
    ...rest,
    get label() {
      return t(`settings.f.${def.key}` as MessageKey);
    },
    get hint() {
      return hasHint ? t(`settings.h.${def.key}` as MessageKey) : undefined;
    },
    get optionLabels() {
      return optionLabels?.();
    },
  };
}

export const FIELDS: Field[] = [
  field({
    key: 'maxConcurrency',
    tab: 'agents',
    type: 'select',
    // The same choices as the selector of the header counter (D83); another number from config.json still shows.
    options: CONCURRENCY_PRESETS,
    optionLabels: () => ({ [AUTO_CONCURRENCY]: t('settings.opt.auto'), [UNLIMITED_CONCURRENCY]: t('settings.opt.unlimited'), '0': t('settings.opt.zero') }),
    hasHint: true,
  }),
  // Antigravity CLI runs have their own limit (D99): next to the Claude Code one, with its own automatic mode (D100).
  field({
    key: 'antigravityConcurrency',
    tab: 'agents',
    type: 'select',
    options: ANTIGRAVITY_CONCURRENCY_PRESETS,
    optionLabels: () => ({ [AUTO_CONCURRENCY]: t('settings.opt.auto'), [UNLIMITED_CONCURRENCY]: t('settings.opt.unlimited'), '0': t('settings.opt.zero') }),
    hasHint: true,
  }),
  // Codex CLI runs have their own fixed concurrency limit (D125), without automatic pacing.
  field({
    key: 'codexConcurrency',
    tab: 'agents',
    type: 'select',
    options: CODEX_CONCURRENCY_PRESETS,
    optionLabels: () => ({ [UNLIMITED_CONCURRENCY]: t('settings.opt.unlimited'), '0': t('settings.opt.zero') }),
    hasHint: true,
  }),
  // OpenRouter and Ollama (D143): fixed limits like Codex; a local model shares one machine.
  field({
    key: 'openrouterConcurrency',
    tab: 'agents',
    type: 'select',
    options: CODEX_CONCURRENCY_PRESETS,
    optionLabels: () => ({ [UNLIMITED_CONCURRENCY]: t('settings.opt.unlimited'), '0': t('settings.opt.zero') }),
    hasHint: true,
  }),
  field({
    key: 'ollamaConcurrency',
    tab: 'agents',
    type: 'select',
    options: CODEX_CONCURRENCY_PRESETS,
    optionLabels: () => ({ [UNLIMITED_CONCURRENCY]: t('settings.opt.unlimited'), '0': t('settings.opt.zero') }),
    hasHint: true,
  }),
  // The agent of every card that does not choose one (D93), on the folder's first page with what all agents share (card #424).
  field({
    key: 'defaultAgent',
    tab: 'agents',
    type: 'select',
    options: AGENTS,
    optionLabels: () => ({ ...AGENT_LABELS }),
    hasHint: true,
  }),
  // Alternative agent when the active one is at its limit (D144).
  field({ key: 'agentFallback', tab: 'agents', type: 'boolean', hasHint: true }),
  field({ key: 'fallbackAgents', tab: 'agents', type: 'text', hasHint: true }),
  // How a delivered card goes back to the agent (D129); a card can choose its own.
  field({
    key: 'resumeMode',
    tab: 'runs',
    type: 'select',
    options: RESUME_MODES,
    optionLabels: () => ({ auto: t('settings.opt.resumeAuto'), handoff: t('settings.opt.resumeHandoff'), resume: t('settings.opt.resumeResume') }),
    hasHint: true,
  }),
  field({ key: 'autoSplit', tab: 'runs', type: 'boolean', hasHint: true }),
  field({ key: 'userProfile', tab: 'runs', type: 'textarea' }),
  // Plugins of every run (D128); a project and a card add their own rules on top.
  field({ key: 'runPlugins', tab: 'runs', type: 'text', hasHint: true }),
  field({ key: 'workspaceDir', tab: 'git', type: 'text', emptyIsNull: true, hasHint: true }),
  field({ key: 'prPolicy', tab: 'git', type: 'select', options: ['none', 'push_branch', 'open_pr'], hasHint: true }),
  field({ key: 'protectedBranches', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'jiraBaseUrl', tab: 'organization', type: 'text', hasHint: true }),
  field({ key: 'jiraProjectKeys', tab: 'organization', type: 'text', hasHint: true }),
  field({ key: 'mirrorRepoPath', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'mirrorBaseBranch', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'mirrorExclude', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'mirrorGhUser', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'mirrorBlockTerms', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'mirrorAutoMerge', tab: 'git', type: 'boolean', hasHint: true }),
  field({
    key: 'selfUpdate',
    tab: 'git',
    type: 'select',
    options: SELF_UPDATE_MODES,
    optionLabels: () => ({ off: t('settings.opt.selfUpdateOff'), notify: t('settings.opt.selfUpdateNotify'), auto: t('settings.opt.selfUpdateAuto') }),
    hasHint: true,
  }),
  field({ key: 'selfUpdateSource', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'selfUpdateAuthors', tab: 'git', type: 'text', hasHint: true }),
  field({ key: 'defaultBaseBranch', tab: 'git', type: 'text' }),
  field({ key: 'worktreeRoot', tab: 'git', type: 'text', emptyIsNull: true, hasHint: true }),
  field({
    key: 'defaultModel',
    tab: 'claude',
    type: 'select',
    options: ['', ...MODEL_OPTIONS.map((m) => m.id)],
    optionLabels: () => ({ '': t('settings.opt.claudeDefault'), ...Object.fromEntries(MODEL_OPTIONS.map((m) => [m.id, m.label])) }),
    hasHint: true,
  }),
  field({
    key: 'defaultEffort',
    tab: 'claude',
    type: 'select',
    options: ['', ...EFFORT_LEVELS],
    optionLabels: () => ({ '': t('settings.opt.claudeDefault'), ...EFFORT_LABELS }),
    hasHint: true,
  }),
  field({ key: 'defaultPermissionMode', tab: 'claude', type: 'select', options: ['', 'acceptEdits', 'auto', 'manual', 'dontAsk', 'plan'], hasHint: true }),
  field({ key: 'claudeBin', tab: 'claude', type: 'text' }),
  field({ key: 'claudeHome', tab: 'claude', type: 'text' }),
  field({ key: 'classificationModel', tab: 'claude', type: 'text', hasHint: true }),
  field({ key: 'agendaRefreshMinutes', tab: 'claude', type: 'number', hasHint: true }),
  field({ key: 'slackRefreshMinutes', tab: 'claude', type: 'number', hasHint: true }),
  field({ key: 'mailRefreshMinutes', tab: 'claude', type: 'number', hasHint: true }),
  field({ key: 'heartbeatSeconds', tab: 'claude', type: 'number' }),
  field({ key: 'transcriptRetentionDays', tab: 'claude', type: 'number' }),
  // Weights of the "tokens equivalentes" (D126).
  field({ key: 'tokenWeightInput', tab: 'claude', type: 'number', min: 0, step: 0.05, hasHint: true }),
  field({ key: 'tokenWeightCacheWrite', tab: 'claude', type: 'number', min: 0, step: 0.05, hasHint: true }),
  field({ key: 'tokenWeightCacheRead', tab: 'claude', type: 'number', min: 0, step: 0.05 }),
  field({ key: 'tokenWeightOutput', tab: 'claude', type: 'number', min: 0, step: 0.05 }),
  // Antigravity CLI (D93): how Antigravity CLI runs. Which agent runs the cards is on the Runs tab.
  field({
    key: 'antigravityModel',
    tab: 'antigravity',
    type: 'select',
    options: ['', ...ANTIGRAVITY_MODEL_OPTIONS.map((m) => m.id)],
    optionLabels: () => ({ '': t('settings.opt.antigravityDefault'), ...Object.fromEntries(ANTIGRAVITY_MODEL_OPTIONS.map((m) => [m.id, m.label])) }),
    hasHint: true,
  }),
  field({
    key: 'antigravityEffort',
    tab: 'antigravity',
    type: 'select',
    options: ['', ...ANTIGRAVITY_EFFORT_LEVELS],
    optionLabels: () => ({ '': t('settings.opt.antigravityEffortDefault'), ...EFFORT_LABELS }),
    hasHint: true,
  }),
  field({ key: 'antigravityBin', tab: 'antigravity', type: 'text', hasHint: true }),
  // Codex CLI (D125): how Codex CLI runs.
  field({
    key: 'codexModel',
    tab: 'codex',
    type: 'select',
    options: ['', ...CODEX_MODEL_OPTIONS.map((m) => m.id)],
    optionLabels: () => ({ '': t('settings.opt.codexDefault'), ...Object.fromEntries(CODEX_MODEL_OPTIONS.map((m) => [m.id, m.label])) }),
    hasHint: true,
  }),
  field({
    key: 'codexEffort',
    tab: 'codex',
    type: 'select',
    options: ['', ...CODEX_EFFORT_LEVELS],
    optionLabels: () => ({ '': t('settings.opt.codexDefault'), ...EFFORT_LABELS }),
    hasHint: true,
  }),
  field({ key: 'codexBin', tab: 'codex', type: 'text', hasHint: true }),
  field({ key: 'codexNetworkAccess', tab: 'codex', type: 'boolean', hasHint: true }),
  // OpenRouter (D143): Claude Code on openrouter.ai with the key of the login. The page lists the account's models too.
  field({
    key: 'openrouterModel',
    tab: 'openrouter',
    type: 'select',
    options: ['', ...OPENROUTER_MODEL_OPTIONS.map((m) => m.id)],
    optionLabels: () => ({ '': t('settings.opt.noModel'), ...Object.fromEntries(OPENROUTER_MODEL_OPTIONS.map((m) => [m.id, m.label])) }),
    hasHint: true,
  }),
  field({ key: 'openrouterFastModel', tab: 'openrouter', type: 'text', hasHint: true }),
  // Ollama (D143): Claude Code on the local server. The page lists the models already pulled.
  field({ key: 'ollamaUrl', tab: 'ollama', type: 'text', hasHint: true }),
  field({ key: 'ollamaModel', tab: 'ollama', type: 'text', hasHint: true }),
];

/** Keys whose draft differs from the saved config. */
export function dirtyKeys(config: Config | null, draft: Config): string[] {
  if (!config) return [];
  // Inputs hand back strings ("4"), the config holds numbers (4): compare as text.
  return FIELDS.filter((f) => String(draft[f.key] ?? '') !== String(config[f.key] ?? '')).map((f) => f.key);
}

/**
 * A value changed outside this screen (the header selector of maxConcurrency, D83): the saved copy follows
 * it, and the draft too unless the field holds an edit of its own. null = nothing to change.
 */
export function followLiveValue(key: string, config: Config, draft: Config, live: string): { config: Config; draft: Config } | null {
  if (String(config[key] ?? '') === live) return null;
  const edited = String(draft[key] ?? '') !== String(config[key] ?? '');
  return { config: { ...config, [key]: live }, draft: edited ? draft : { ...draft, [key]: live } };
}

export function toPatchValue(f: Field, value: unknown): unknown {
  if (f.type === 'number') return Number(value);
  if (f.type === 'boolean') return !!value;
  if (f.emptyIsNull && value === '') return null;
  return value;
}
