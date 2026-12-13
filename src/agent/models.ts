import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection meaning "don't pass `--model`; let the agent CLI /
 * account decide". Kept as a real option value (rather than empty string)
 * because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';

/**
 * Sentinel selection meaning "don't pass `-c model_reasoning_effort=...`; let
 * the Codex CLI / config.toml decide". Same non-empty-sentinel rationale as
 * {@link DEFAULT_MODEL}.
 */
export const DEFAULT_REASONING_EFFORT = 'default';

export interface ReasoningEffortOption {
  /** Stored in `preferences.reasoningEffort`, forwarded to Codex as a `-c`
   * config override. `DEFAULT_REASONING_EFFORT` is special-cased to omit it. */
  value: string;
  /** Human-facing label shown in the `/config` picker and `/effort` card. */
  label: string;
  /** Optional one-line description from the Codex model catalog. */
  desc?: string;
}

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag. `DEFAULT_MODEL` is special-cased to omit the flag entirely.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker and `/model` card. */
  label: string;
  /** Optional one-line description (e.g. the provider behind the model). */
  desc?: string;
}

/** One Claude Code model slot as configured by the provider switcher. */
export interface CliModelMapping {
  /** Claude Code alias this slot answers to: opus / fable / sonnet / haiku. */
  alias: string;
  /** Underlying model id, e.g. `claude-opus-5[1M]`. */
  id: string;
  /** Display name the CLI `/model` list shows, e.g. `deepseek-v4.1-flash`. */
  name: string;
  desc: string;
}

/**
 * Order matches the Claude Code `/model` picker so the bridge card lists
 * models in the same sequence the user sees in the terminal.
 */
const CLAUDE_SLOTS: ReadonlyArray<readonly [alias: string, envKey: string]> = [
  ['opus', 'OPUS'],
  ['fable', 'FABLE'],
  ['sonnet', 'SONNET'],
  ['haiku', 'HAIKU'],
];

/**
 * Used only when `~/.claude/settings.json` carries no provider mapping (plain
 * Anthropic account). These aliases are resolved by the Claude CLI itself.
 */
const CLAUDE_FALLBACK_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'fable', label: 'Fable（最新）' },
  { value: 'opus', label: 'Opus（最新）' },
  { value: 'sonnet', label: 'Sonnet（最新）' },
  { value: 'haiku', label: 'Haiku（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/**
 * Used only when the Codex model catalog written by the provider switcher is
 * missing. Forwarded to `codex exec --model`.
 */
const CODEX_FALLBACK_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'gpt-5-codex', label: 'GPT-5 Codex' },
  { value: 'gpt-5', label: 'GPT-5' },
  { value: 'o3', label: 'o3' },
];

/**
 * Read the model slots the Claude CLI shows in `/model`. These come from the
 * `ANTHROPIC_DEFAULT_<SLOT>_MODEL[_NAME|_DESCRIPTION]` env block that the
 * provider switcher (e.g. CC Switch) writes into `~/.claude/settings.json`.
 * Read on every call so a provider switch takes effect without a restart.
 */
export function readCliModelMappings(): CliModelMapping[] {
  try {
    const settings = JSON.parse(
      readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'),
    ) as { env?: Record<string, string> };
    const env = settings.env ?? {};
    const out: CliModelMapping[] = [];
    for (const [alias, key] of CLAUDE_SLOTS) {
      const id = env[`ANTHROPIC_DEFAULT_${key}_MODEL`];
      if (!id) continue;
      out.push({
        alias,
        id,
        name: env[`ANTHROPIC_DEFAULT_${key}_MODEL_NAME`] || id,
        desc: env[`ANTHROPIC_DEFAULT_${key}_MODEL_DESCRIPTION`] || '',
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Claude picker options. Mirrors the CLI `/model` list: the mapped display
 * names (which the provider proxy accepts as `--model` values) after a
 * "follow default" entry. Falls back to the static aliases when no mapping
 * exists.
 */
function claudeModels(): ModelOption[] {
  const mapped = readCliModelMappings();
  if (mapped.length === 0) return CLAUDE_FALLBACK_MODELS;
  const seen = new Set<string>([DEFAULT_MODEL]);
  const out: ModelOption[] = [{ value: DEFAULT_MODEL, label: '跟随默认（不指定）' }];
  for (const m of mapped) {
    if (seen.has(m.name)) continue;
    seen.add(m.name);
    out.push({ value: m.name, label: m.name, ...(m.desc ? { desc: m.desc } : {}) });
  }
  return out;
}

/** The model picker options for a profile's agent kind. */
export function supportedModels(agentKind: AgentKind): ModelOption[] {
  return agentKind === 'codex' ? codexModels() : claudeModels();
}

/**
 * True when `~/.codex/config.toml` routes Codex through a custom provider
 * (the provider switcher's proxy). False means Codex talks to the official
 * backend, where `models_cache.json` is authoritative.
 */
function codexUsesCustomProvider(): boolean {
  try {
    const toml = readFileSync(join(homedir(), '.codex', 'config.toml'), 'utf8');
    const m = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(toml);
    return Boolean(m && m[1] && m[1] !== 'openai');
  } catch {
    return false;
  }
}

/** One raw entry from either Codex model catalog, including its reasoning tiers. */
interface CodexCatalogEntry {
  slug: string;
  label: string;
  desc?: string;
  levels: Array<{ effort: string; description?: string }>;
}

function normalizeReasoningLevels(input: unknown): CodexCatalogEntry['levels'] {
  if (!Array.isArray(input)) return [];
  const out: CodexCatalogEntry['levels'] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const level = raw as { effort?: unknown; description?: unknown };
    if (typeof level.effort !== 'string' || !level.effort) continue;
    out.push({
      effort: level.effort,
      ...(typeof level.description === 'string' ? { description: level.description } : {}),
    });
  }
  return out;
}

/** Proxy-mode catalog written by the provider switcher. */
function readCodexProxyEntries(): CodexCatalogEntry[] {
  try {
    const catalog = JSON.parse(
      readFileSync(join(homedir(), '.codex', 'cc-switch-model-catalog.json'), 'utf8'),
    ) as {
      models?: Array<{
        slug?: string;
        display_name?: string;
        description?: string;
        supported_reasoning_levels?: unknown;
      }>;
    };
    const seen = new Set<string>([DEFAULT_MODEL]);
    const out: CodexCatalogEntry[] = [];
    for (const m of catalog.models ?? []) {
      const value = m.slug;
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const label = m.display_name || value;
      const desc = m.description && m.description !== label ? m.description : '';
      out.push({
        slug: value,
        label,
        ...(desc ? { desc } : {}),
        levels: normalizeReasoningLevels(m.supported_reasoning_levels),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Official-mode catalog: the model list the Codex CLI itself fetched
 * (`~/.codex/models_cache.json`). Entries flagged `visibility: "hide"` are
 * internal and never shown in the CLI picker, so they are dropped here too.
 */
function readCodexOfficialEntries(): CodexCatalogEntry[] {
  try {
    const cache = JSON.parse(
      readFileSync(join(homedir(), '.codex', 'models_cache.json'), 'utf8'),
    ) as {
      models?: Array<{
        slug?: string;
        display_name?: string;
        description?: string;
        visibility?: string;
        supported_reasoning_levels?: unknown;
      }>;
    };
    const all = cache.models ?? [];
    const visible = all.filter((m) => m.visibility !== 'hide');
    const source = visible.length > 0 ? visible : all;
    const seen = new Set<string>([DEFAULT_MODEL]);
    const out: CodexCatalogEntry[] = [];
    for (const m of source) {
      const value = m.slug;
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const label = m.display_name || value;
      const desc = m.description && m.description !== label ? m.description : '';
      out.push({
        slug: value,
        label,
        ...(desc ? { desc } : {}),
        levels: normalizeReasoningLevels(m.supported_reasoning_levels),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function readCodexEntries(): CodexCatalogEntry[] {
  return codexUsesCustomProvider() ? readCodexProxyEntries() : readCodexOfficialEntries();
}

function entriesToOptions(entries: CodexCatalogEntry[]): ModelOption[] {
  return entries.map((entry) => ({
    value: entry.slug,
    label: entry.label,
    ...(entry.desc ? { desc: entry.desc } : {}),
  }));
}

/**
 * Codex model options, resolved against the mode Codex is currently
 * configured for: proxy catalog when a custom provider is set, otherwise the
 * official model cache. Read on every call so a provider switch shows up
 * without restarting the bridge.
 */
export function readCodexCatalog(): ModelOption[] {
  return entriesToOptions(readCodexEntries());
}

function codexModels(): ModelOption[] {
  const catalog = readCodexCatalog();
  if (catalog.length === 0) return CODEX_FALLBACK_MODELS;
  return [{ value: DEFAULT_MODEL, label: '跟随默认（不指定）' }, ...catalog];
}

/** True when the selection means "use the agent default" (no `--model`). */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/**
 * Coerce a stored model preference into a value guaranteed to be one of the
 * current agent's picker options — Feishu's `select_static` requires
 * `initial_option` to match an option value exactly. Unknown / cross-agent
 * values (e.g. a Claude alias left over after switching a profile to Codex,
 * or a provider model that was removed from settings) fall back to
 * {@link DEFAULT_MODEL}.
 */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return supportedModels(agentKind).some((m) => m.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string to hand the agent, or `undefined` to omit
 * the `--model` flag. Cross-agent / unknown values are treated as "default".
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeModelSelection(agentKind, value);
  return supportedModels(agentKind).find((m) => m.value === normalized)?.label ?? normalized;
}

/** Human labels for the reasoning tiers Codex reports in its model catalog. */
const REASONING_EFFORT_META: Record<string, { label: string; desc: string }> = {
  none: { label: '关闭思考', desc: '不启用推理' },
  low: { label: '低', desc: '响应更快，推理更轻' },
  medium: { label: '中', desc: '速度与推理深度平衡' },
  high: { label: '高', desc: '更深的推理，适合复杂问题' },
  xhigh: { label: '极高', desc: '额外加深推理' },
  max: { label: '最高', desc: '最难的问题用最深推理' },
  ultra: { label: '极限', desc: '最深推理，可自动委派任务' },
  persistent: { label: '持续', desc: '长时间任务持续工作' },
};

/** Used when no Codex model catalog is readable at all. */
const FALLBACK_REASONING_LEVELS: CodexCatalogEntry['levels'] = [
  { effort: 'low' },
  { effort: 'medium' },
  { effort: 'high' },
];

/**
 * Levels accepted by `claude --effort` (Claude Code 2.1+). Claude does not
 * publish per-model tiers, so this is a static list.
 */
const CLAUDE_REASONING_LEVELS: CodexCatalogEntry['levels'] = [
  { effort: 'low' },
  { effort: 'medium' },
  { effort: 'high' },
  { effort: 'xhigh' },
  { effort: 'max' },
];

/**
 * Reasoning tiers the *currently selected* Codex model advertises. Returns an
 * empty list for a selected model whose catalog entry carries no levels.
 */
function readCodexReasoningLevels(modelValue: string | undefined): CodexCatalogEntry['levels'] {
  const entries = readCodexEntries();
  if (entries.length === 0) return FALLBACK_REASONING_LEVELS;
  const selected = isDefaultModel(modelValue)
    ? undefined
    : entries.find((entry) => entry.slug === modelValue);
  if (selected) return selected.levels;
  if (!isDefaultModel(modelValue)) return [];
  // "Follow default": show the union so the picker stays stable regardless of
  // which model Codex itself picks from config.toml.
  const seen = new Set<string>();
  const out: CodexCatalogEntry['levels'] = [];
  for (const entry of entries) {
    for (const level of entry.levels) {
      if (seen.has(level.effort)) continue;
      seen.add(level.effort);
      out.push(level);
    }
  }
  return out.length > 0 ? out : FALLBACK_REASONING_LEVELS;
}

/**
 * Picker options for reasoning effort. Codex tiers come from its model
 * catalog (per selected model); Claude uses the levels `claude --effort`
 * accepts. Both lists are led by the "follow the CLI default" sentinel.
 */
export function supportedReasoningEfforts(
  agentKind: AgentKind,
  modelValue: string | undefined,
): ReasoningEffortOption[] {
  const levels =
    agentKind === 'claude'
      ? CLAUDE_REASONING_LEVELS
      : readCodexReasoningLevels(normalizeModelSelection(agentKind, modelValue));
  const seen = new Set<string>([DEFAULT_REASONING_EFFORT]);
  const out: ReasoningEffortOption[] = [
    {
      value: DEFAULT_REASONING_EFFORT,
      label:
        agentKind === 'claude'
          ? '跟随 CLI 默认（不指定）'
          : '跟随当前配置（不指定）',
      desc:
        agentKind === 'claude'
          ? '不传 --effort，由 Claude Code 自己决定'
          : '沿用 Codex 自己的 model_reasoning_effort',
    },
  ];
  for (const level of levels) {
    if (seen.has(level.effort)) continue;
    seen.add(level.effort);
    const meta = REASONING_EFFORT_META[level.effort];
    const label = meta ? `${meta.label}（${level.effort}）` : level.effort;
    const desc = level.description || meta?.desc;
    out.push({ value: level.effort, label, ...(desc ? { desc } : {}) });
  }
  return out;
}

/**
 * Coerce a stored effort into a value valid for the selected agent/model,
 * falling back to the sentinel. Prevents a leftover Codex `medium` from
 * breaking a model that only supports `none`, and catches stale values from
 * the other agent kind.
 */
export function normalizeReasoningEffort(
  agentKind: AgentKind,
  modelValue: string | undefined,
  value: string | undefined,
): string {
  if (!value || value === DEFAULT_REASONING_EFFORT) return DEFAULT_REASONING_EFFORT;
  return supportedReasoningEfforts(agentKind, modelValue).some((o) => o.value === value)
    ? value
    : DEFAULT_REASONING_EFFORT;
}

/**
 * Resolve the concrete reasoning effort to hand the agent, or `undefined` to
 * omit the flag and let the CLI's own default apply.
 */
export function resolveReasoningEffort(
  agentKind: AgentKind,
  modelValue: string | undefined,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeReasoningEffort(agentKind, modelValue, value);
  return normalized === DEFAULT_REASONING_EFFORT ? undefined : normalized;
}

/** Picker label for a stored effort, for display in the saved-config card. */
export function reasoningEffortLabel(
  agentKind: AgentKind,
  modelValue: string | undefined,
  value: string | undefined,
): string {
  const normalized = normalizeReasoningEffort(agentKind, modelValue, value);
  return (
    supportedReasoningEfforts(agentKind, modelValue).find((o) => o.value === normalized)?.label ??
    normalized
  );
}
