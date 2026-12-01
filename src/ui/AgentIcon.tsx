// The agent a card runs in, on the card cover (card #197, D98), and the small mark of each agent in the
// runner pill of the header (card #198 review).
// Claude Code: the same Claude avatar the card activity shows (OwnerAvatar). Antigravity CLI: the
// official full-colour icon from antigravity.google, scaled down to 96 px. Codex CLI (D125): a neutral
// terminal prompt drawn in the text colour, not OpenAI's logo, until an official icon is chosen.
import { agentLabel } from '../shared/domain';
import antigravityIcon from './assets/antigravity-icon.png';
import { t } from './i18n';
import { ClaudeIcon, OwnerAvatar } from './OwnerAvatar';

/** Source of the Antigravity icon on the page. */
export const ANTIGRAVITY_ICON_SRC = antigravityIcon;

/** Whether an agent id is Google's: Antigravity CLI, or Gemini CLI on runs from before D93. */
export const isGoogleAgent = (agent: string) => agent === 'antigravity' || agent === 'gemini';

/** Codex CLI's mark: a terminal prompt in the current text colour, so it reads in both themes. */
export function CodexIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5 6.5 8 3 11.5" />
      <path d="M8.5 12h4.5" />
    </svg>
  );
}

/**
 * OpenRouter's and Ollama's marks (D143): neutral glyphs in the text colour, not the brands' logos,
 * as with Codex. OpenRouter: two crossing routes. Ollama: a computer, the model runs on this machine.
 */
export function GatewayIcon({ agent, size }: { agent: 'openrouter' | 'ollama'; size: number }) {
  if (agent === 'openrouter') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 4.5h4.5l3 7H14" />
        <path d="M2 11.5h4.5l3-7H14" />
        <path d="M12 2.5 14 4.5 12 6.5" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="3" width="11" height="7.5" rx="1.2" />
      <path d="M5.5 13.5h5M8 10.5v3" />
    </svg>
  );
}

const isGateway = (agent: string): agent is 'openrouter' | 'ollama' => agent === 'openrouter' || agent === 'ollama';

/** The agent's mark on the card cover, in the slot the owner avatar used to take (D86). */
export function AgentAvatar({ agent, running }: { agent: string; running: boolean }) {
  const name = agentLabel(agent);
  const text = t(running ? 'board.tile.agentRunning' : 'board.tile.agent', { name });
  if (isGateway(agent)) {
    return (
      <span className={'avatar agent agent-codex agent-' + agent} role="img" aria-label={text} title={text}>
        <GatewayIcon agent={agent} size={14} />
      </span>
    );
  }
  if (agent === 'codex') {
    return (
      <span className="avatar agent agent-codex" role="img" aria-label={text} title={text}>
        <CodexIcon size={14} />
      </span>
    );
  }
  if (!isGoogleAgent(agent)) return <OwnerAvatar owner="claude" label={text} />;
  return (
    <span className="avatar agent agent-antigravity" role="img" aria-label={text} title={text}>
      <img src={antigravityIcon} width={16} height={16} alt="" draggable={false} />
    </span>
  );
}

/**
 * The agent's small mark in the runner pill (card #198 review): before the run count and before each
 * usage line, so the pill says whose runs and whose plan without spelling the name. The name is the label.
 */
export function AgentMark({ agent }: { agent: string }) {
  const name = agentLabel(agent);
  if (isGateway(agent)) {
    return (
      <span className={'agent-mark codex ' + agent} role="img" aria-label={name} title={name}>
        <GatewayIcon agent={agent} size={12} />
      </span>
    );
  }
  if (agent === 'codex') {
    return (
      <span className="agent-mark codex" role="img" aria-label={name} title={name}>
        <CodexIcon size={12} />
      </span>
    );
  }
  if (!isGoogleAgent(agent)) {
    return (
      <span className="agent-mark claude" role="img" aria-label={name} title={name}>
        <ClaudeIcon size={10} />
      </span>
    );
  }
  return (
    <span className="agent-mark antigravity" role="img" aria-label={name} title={name}>
      <img src={antigravityIcon} width={14} height={14} alt="" draggable={false} />
    </span>
  );
}
