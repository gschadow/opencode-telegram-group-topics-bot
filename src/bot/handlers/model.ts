import { Context, InlineKeyboard } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { interactionManager } from "../../interaction/manager.js";
import type { InteractionMetadata } from "../../interaction/types.js";
import {
  isTelegramMessageNotModifiedError,
  retryOnTelegramRateLimit,
} from "../utils/send-with-markdown-fallback.js";
import { getModelSelectionLists } from "../../model/manager.js";
import { readScopeSessionModel, writeSessionModel } from "../../model/session-state.js";
import { getCurrentSession } from "../../session/manager.js";
import { formatModelForDisplay } from "../../model/types.js";
import type { FavoriteModel, ModelInfo, ModelSelectionLists } from "../../model/types.js";
import { formatVariantForButton } from "../../variant/manager.js";
import { logger } from "../../utils/logger.js";
import { config } from "../../config.js";
import { createMainKeyboard } from "../utils/keyboard.js";
import { getStoredAgent, resolveProjectAgent } from "../../agent/manager.js";
import { setGroupDefaultModel } from "../../settings/manager.js";
import { pinnedMessageManager } from "../../pinned/manager.js";
import { keyboardManager } from "../../keyboard/manager.js";
import {
  appendInlineMenuCancelButton,
  clearActiveInlineMenu,
  ensureActiveInlineMenu,
  replyWithInlineMenu,
} from "./inline-menu.js";
import { t } from "../../i18n/index.js";
import {
  SCOPE_CONTEXT,
  getScopeFromContext,
  getScopeFromKey,
  getScopeKeyFromContext,
  getThreadSendOptions,
} from "../scope.js";

const MODEL_CATALOG_PAGE_CALLBACK_PREFIX = "model:page:";
const MODEL_PICK_CALLBACK_PREFIX = "model:pick:";
const MODEL_BROWSE_CALLBACK = "model:browse";
const MODEL_FAVORITES_CALLBACK = "model:favorites";
const MODEL_CLEAR_FILTER_CALLBACK = "model:clear-filter";
const MODEL_PIN_CALLBACK = "model:pin";
const MODEL_FILTER_METADATA_KEY = "modelFilter";
const MODEL_CHOICES_METADATA_KEY = "modelChoices";
const MAX_INLINE_BUTTON_LABEL_LENGTH = 64;
/**
 * Telegram rejects the whole message when any `callback_data` exceeds 64 BYTES
 * (400 BUTTON_DATA_INVALID). Ollama model ids like
 * "hf.co/hauhaucs/qwen3.6-35b-a3b-uncensored-hauhaucs-aggressive:latest" blow
 * past that when embedded as "model:<provider>:<modelID>" — which is exactly
 * what made the catalog freeze when it reached the ollama pages. Model buttons
 * therefore carry an index into the current menu's choice list, kept in the
 * interaction metadata.
 */
const MODEL_PICK_MAX_INDEX = 999;

interface CatalogModel {
  providerID: string;
  modelID: string;
}

interface ModelsPaginationRange {
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

async function getCatalogModels(): Promise<CatalogModel[]> {
  const { data, error } = await opencodeClient.config.providers();

  if (error || !data) {
    throw error || new Error("No data received from server");
  }

  const models: CatalogModel[] = [];

  for (const provider of data.providers) {
    for (const modelID of Object.keys(provider.models)) {
      models.push({ providerID: provider.id, modelID });
    }
  }

  return models;
}

/**
 * Normalize a user supplied model filter.
 * Returns null for "no filter" (empty/whitespace only input).
 */
export function normalizeModelFilter(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const normalized = raw.trim().replace(/\s+/g, " ").toLowerCase();

  return normalized.length > 0 ? normalized : null;
}

/**
 * Keep the catalog entries whose "provider/model" id contains the filter.
 * A filter never matches across the provider separator, so "llama" finds
 * "ollama/llama..." but "ollama google" finds nothing.
 */
export function filterCatalogModels(
  models: CatalogModel[],
  filter: string | null,
): CatalogModel[] {
  const needle = normalizeModelFilter(filter);

  if (!needle) {
    return models;
  }

  return models.filter((model) =>
    `${model.providerID}/${model.modelID}`.toLowerCase().includes(needle),
  );
}

function getScopeMetadata(scopeKey: string): InteractionMetadata | null {
  return interactionManager.getSnapshot(scopeKey)?.metadata ?? null;
}

function isCatalogModel(value: unknown): value is CatalogModel {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as { providerID?: unknown; modelID?: unknown };

  return typeof candidate.providerID === "string" && typeof candidate.modelID === "string";
}

function getActiveModelChoices(ctx: Context): CatalogModel[] | null {
  const metadata = getScopeMetadata(getScopeKeyFromContext(ctx));
  const choices = metadata?.[MODEL_CHOICES_METADATA_KEY];

  if (!Array.isArray(choices) || !choices.every(isCatalogModel)) {
    return null;
  }

  return choices;
}

export function parseModelPickIndex(data: string): number | null {
  if (!data.startsWith(MODEL_PICK_CALLBACK_PREFIX)) {
    return null;
  }

  const rawIndex = data.slice(MODEL_PICK_CALLBACK_PREFIX.length);

  if (!/^\d+$/.test(rawIndex)) {
    return null;
  }

  const index = Number.parseInt(rawIndex, 10);

  return index <= MODEL_PICK_MAX_INDEX ? index : null;
}

function formatModelPickCallback(index: number): string {
  return `${MODEL_PICK_CALLBACK_PREFIX}${index}`;
}

/**
 * Resolve a model button callback to the model it points at.
 * Buttons carry an index into the current menu's choice list (64-byte
 * callback_data limit); the legacy "model:<provider>:<modelID>" form is still
 * accepted for messages that survived a restart.
 */
export function resolveSelectedModel(
  ctx: Context,
  callbackData: string,
): { providerID: string; modelID: string } | null {
  if (callbackData.startsWith(MODEL_PICK_CALLBACK_PREFIX)) {
    const index = parseModelPickIndex(callbackData);
    const choice = index === null ? undefined : getActiveModelChoices(ctx)?.[index];

    return choice ? { providerID: choice.providerID, modelID: choice.modelID } : null;
  }

  const parts = callbackData.split(":");
  if (parts.length < 3 || parts[0] !== "model") {
    return null;
  }

  return { providerID: parts[1], modelID: parts.slice(2).join(":") };
}

function setActiveModelMenuState(
  ctx: Context,
  options: { choices?: CatalogModel[] | null; filter?: string | null },
): void {
  const scopeKey = getScopeKeyFromContext(ctx);
  const state = interactionManager.getSnapshot(scopeKey);

  if (!state || state.kind !== "inline") {
    return;
  }

  const metadata: InteractionMetadata = { ...state.metadata };
  const filter = normalizeModelFilter(options.filter);

  if (filter) {
    metadata[MODEL_FILTER_METADATA_KEY] = filter;
  } else {
    delete metadata[MODEL_FILTER_METADATA_KEY];
  }

  if (options.choices) {
    metadata[MODEL_CHOICES_METADATA_KEY] = options.choices;
  } else {
    delete metadata[MODEL_CHOICES_METADATA_KEY];
  }

  interactionManager.transition({ metadata }, scopeKey);
}

function getActiveModelFilter(ctx: Context): string | null {
  const metadata = getScopeMetadata(getScopeKeyFromContext(ctx));

  if (!metadata) {
    return null;
  }

  return normalizeModelFilter(metadata[MODEL_FILTER_METADATA_KEY]);
}

export function calculateModelsPaginationRange(
  totalModels: number,
  page: number,
  pageSize: number,
): ModelsPaginationRange {
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(totalModels / safePageSize));
  const normalizedPage = Math.min(Math.max(0, page), totalPages - 1);
  const startIndex = normalizedPage * safePageSize;
  const endIndex = Math.min(startIndex + safePageSize, totalModels);

  return {
    page: normalizedPage,
    totalPages,
    startIndex,
    endIndex,
  };
}

export function parseModelPageCallback(data: string): number | null {
  if (!data.startsWith(MODEL_CATALOG_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const rawPage = data.slice(MODEL_CATALOG_PAGE_CALLBACK_PREFIX.length);
  if (!/^\d+$/.test(rawPage)) {
    return null;
  }

  return Number.parseInt(rawPage, 10);
}

function formatCatalogModelButtonLabel(model: CatalogModel, isActive: boolean): string {
  const prefix = isActive ? "✅ " : "";
  const fullLabel = `${model.providerID}/${model.modelID}`;

  if (fullLabel.length <= MAX_INLINE_BUTTON_LABEL_LENGTH - prefix.length) {
    return `${prefix}${fullLabel}`;
  }

  return `${prefix}${fullLabel.slice(0, Math.max(0, MAX_INLINE_BUTTON_LABEL_LENGTH - prefix.length - 3))}...`;
}

function buildModelCatalogMenuText(
  page: number,
  totalPages: number,
  options?: { filter?: string | null; count?: number },
): string {
  const filter = normalizeModelFilter(options?.filter);
  const baseText = filter
    ? t("model.menu.browse_filtered", {
        filter,
        count: String(options?.count ?? 0),
      })
    : t("model.menu.browse");
  const lines = [baseText];

  if (totalPages > 1) {
    lines.push(
      t("model.menu.page_indicator", {
        current: String(page + 1),
        total: String(totalPages),
      }),
    );
  }

  if (page === 0) {
    lines.push(t("model.menu.filter_hint"));
  }

  return lines.join("\n\n");
}

function buildModelCatalogKeyboard(
  catalogModels: CatalogModel[],
  page: number,
  currentModel?: ModelInfo,
  filter?: string | null,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const pageSize = config.bot.modelsListLimit;
  const {
    page: normalizedPage,
    totalPages,
    startIndex,
    endIndex,
  } = calculateModelsPaginationRange(catalogModels.length, page, pageSize);

  catalogModels.slice(startIndex, endIndex).forEach((model, index) => {
    const isActive =
      currentModel &&
      model.providerID === currentModel.providerID &&
      model.modelID === currentModel.modelID;
    const label = formatCatalogModelButtonLabel(model, Boolean(isActive));

    // Index is absolute in the (filtered) catalog so paging stays valid.
    keyboard.text(label, formatModelPickCallback(startIndex + index)).row();
  });

  if (totalPages > 1) {
    if (normalizedPage > 0) {
      keyboard.text(
        t("model.button.prev_page"),
        `${MODEL_CATALOG_PAGE_CALLBACK_PREFIX}${normalizedPage - 1}`,
      );
    }

    if (normalizedPage < totalPages - 1) {
      keyboard.text(
        t("model.button.next_page"),
        `${MODEL_CATALOG_PAGE_CALLBACK_PREFIX}${normalizedPage + 1}`,
      );
    }

    keyboard.row();
  }

  keyboard.text(t("model.button.favorites"), MODEL_FAVORITES_CALLBACK);

  if (normalizeModelFilter(filter)) {
    keyboard.text(t("model.button.clear_filter"), MODEL_CLEAR_FILTER_CALLBACK);
  }

  keyboard.row();

  return keyboard;
}

/**
 * Edit the catalog menu message, tolerating "message is not modified" and
 * Telegram flood control (a fast page-tapper otherwise sees the menu freeze).
 */
async function editCatalogMessage(
  ctx: Context,
  text: string,
  keyboard: InlineKeyboard,
): Promise<void> {
  try {
    await retryOnTelegramRateLimit(() => ctx.editMessageText(text, { reply_markup: keyboard }));
  } catch (err) {
    if (isTelegramMessageNotModifiedError(err)) {
      return;
    }

    throw err;
  }
}

async function handleCatalogPage(ctx: Context, page: number): Promise<void> {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const filter = getActiveModelFilter(ctx);
    const currentModel = (await readScopeSessionModel(scopeKey)) ?? undefined;
    const catalogModels = filterCatalogModels(await getCatalogModels(), filter);

    if (catalogModels.length === 0) {
      await ctx.answerCallbackQuery({ text: t("model.page_empty_callback") });
      return;
    }

    const pageSize = config.bot.modelsListLimit;
    const {
      page: normalizedPage,
      totalPages,
      startIndex,
    } = calculateModelsPaginationRange(catalogModels.length, page, pageSize);

    if (startIndex >= catalogModels.length) {
      await ctx.answerCallbackQuery({ text: t("model.page_empty_callback") });
      return;
    }

    const keyboard = buildModelCatalogKeyboard(catalogModels, normalizedPage, currentModel, filter);
    appendInlineMenuCancelButton(keyboard, "model");

    setActiveModelMenuState(ctx, { choices: catalogModels, filter });

    await ctx.answerCallbackQuery();
    await editCatalogMessage(
      ctx,
      buildModelCatalogMenuText(normalizedPage, totalPages, {
        filter,
        count: catalogModels.length,
      }),
      keyboard,
    );
  } catch (err) {
    logger.error("[ModelHandler] Error loading model catalog page:", err);
    await ctx.answerCallbackQuery({ text: t("model.page_load_error_callback") }).catch(() => {});
  }
}

async function openCatalogBrowser(ctx: Context): Promise<void> {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const currentModel = (await readScopeSessionModel(scopeKey)) ?? undefined;
    const catalogModels = await getCatalogModels();

    if (catalogModels.length === 0) {
      await ctx.answerCallbackQuery({ text: t("model.menu.browse_empty") });
      return;
    }

    setActiveModelMenuState(ctx, { choices: catalogModels, filter: null });

    const { totalPages } = calculateModelsPaginationRange(
      catalogModels.length,
      0,
      config.bot.modelsListLimit,
    );
    const keyboard = buildModelCatalogKeyboard(catalogModels, 0, currentModel);
    appendInlineMenuCancelButton(keyboard, "model");

    await ctx.answerCallbackQuery();
    await editCatalogMessage(
      ctx,
      buildModelCatalogMenuText(0, totalPages, { count: catalogModels.length }),
      keyboard,
    );
  } catch (err) {
    logger.error("[ModelHandler] Error opening model catalog:", err);
    await ctx.answerCallbackQuery({ text: t("model.browse_error") }).catch(() => {});
  }
}

/**
 * Open the catalog filtered by a substring, as a fresh message.
 * Used by `/models <filter>`.
 */
async function openFilteredCatalog(ctx: Context, filter: string): Promise<void> {
  const catalogModels = await getCatalogModels();
  const matches = filterCatalogModels(catalogModels, filter);

  if (matches.length === 0) {
    const providers = [...new Set(catalogModels.map((model) => model.providerID))];
    const threadId = getScopeFromContext(ctx)?.threadId ?? null;

    await ctx.reply(
      t("model.filter.no_match", {
        filter,
        providers: providers.join(", "),
      }),
      getThreadSendOptions(threadId),
    );
    return;
  }

  const scopeKey = getScopeKeyFromContext(ctx);
  const currentModel = (await readScopeSessionModel(scopeKey)) ?? undefined;
  const { totalPages } = calculateModelsPaginationRange(
    matches.length,
    0,
    config.bot.modelsListLimit,
  );
  const keyboard = buildModelCatalogKeyboard(matches, 0, currentModel, filter);

  await replyWithInlineMenu(ctx, {
    menuKind: "model",
    text: buildModelCatalogMenuText(0, totalPages, { filter, count: matches.length }),
    keyboard,
    metadata: {
      [MODEL_FILTER_METADATA_KEY]: filter,
      [MODEL_CHOICES_METADATA_KEY]: matches,
    },
  });
}

async function showFavoritesMenu(ctx: Context): Promise<void> {
  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    const currentModel = (await readScopeSessionModel(scopeKey)) ?? undefined;
    const { text, keyboard, choices } = await buildFavoritesMenuView(currentModel);

    // Pin the session's current model as the group default for NEW sessions.
    // This never changes the current session's model.
    const scope = getScopeFromKey(scopeKey);
    if (currentModel && scope && scope.context !== SCOPE_CONTEXT.DM) {
      keyboard.row().text(t("model.pin.button"), MODEL_PIN_CALLBACK);
    }

    appendInlineMenuCancelButton(keyboard, "model");

    setActiveModelMenuState(ctx, { choices, filter: getActiveModelFilter(ctx) });

    await ctx.answerCallbackQuery();
    await editCatalogMessage(ctx, text, keyboard);
  } catch (err) {
    logger.error("[ModelHandler] Error showing favorites menu:", err);
    await ctx.answerCallbackQuery({ text: t("model.menu.error") }).catch(() => {});
  }
}

/**
 * Store the session's current model as the group's preferred model for new
 * sessions. Deliberately does not touch the current session: a session keeps
 * its model until the user changes it.
 */
async function handlePinGroupDefault(ctx: Context, scopeKey: string): Promise<void> {
  const scope = getScopeFromKey(scopeKey);
  if (!scope || scope.context === SCOPE_CONTEXT.DM) {
    await ctx.answerCallbackQuery({ text: t("model.pin.only_groups"), show_alert: true }).catch(() => {});
    return;
  }

  const model = await readScopeSessionModel(scopeKey);
  if (!model) {
    await ctx.answerCallbackQuery({ text: t("model.pin.no_session"), show_alert: true }).catch(() => {});
    return;
  }

  setGroupDefaultModel(scope.chatId, model);
  logger.info(
    `[ModelHandler] Pinned ${model.providerID}/${model.modelID} as the default for new sessions in chat ${scope.chatId}`,
  );
  await ctx
    .answerCallbackQuery({
      text: t("model.pin.success", { model: `${model.providerID}/${model.modelID}` }),
    })
    .catch(() => {});
}

function buildModelSelectionMenuText(modelLists: ModelSelectionLists): string {
  const lines = [t("model.menu.select"), t("model.menu.favorites_title")];

  if (modelLists.favorites.length === 0) {
    lines.push(t("model.menu.favorites_empty"));
  }

  lines.push(t("model.menu.recent_title"));

  if (modelLists.recent.length === 0) {
    lines.push(t("model.menu.recent_empty"));
  }

  lines.push(t("model.menu.filter_hint"));

  return lines.join("\n");
}

/**
 * Handle model selection callback
 * @param ctx grammY context
 * @returns true if handled, false otherwise
 */
export async function handleModelSelect(ctx: Context): Promise<boolean> {
  const callbackQuery = ctx.callbackQuery;

  if (!callbackQuery?.data || !callbackQuery.data.startsWith("model:")) {
    return false;
  }

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "model");
  if (!isActiveMenu) {
    return true;
  }

  logger.debug(`[ModelHandler] Received callback: ${callbackQuery.data}`);

  try {
    const scopeKey = getScopeKeyFromContext(ctx);
    if (ctx.chat) {
      keyboardManager.initialize(ctx.api, ctx.chat.id, scopeKey);
    }

    const page = parseModelPageCallback(callbackQuery.data);
    if (page !== null) {
      await handleCatalogPage(ctx, page);
      return true;
    }

    if (callbackQuery.data === MODEL_BROWSE_CALLBACK) {
      await openCatalogBrowser(ctx);
      return true;
    }

    if (callbackQuery.data === MODEL_CLEAR_FILTER_CALLBACK) {
      setActiveModelMenuState(ctx, { choices: null, filter: null });
      await openCatalogBrowser(ctx);
      return true;
    }

    if (callbackQuery.data === MODEL_FAVORITES_CALLBACK) {
      await showFavoritesMenu(ctx);
      return true;
    }

    if (callbackQuery.data === MODEL_PIN_CALLBACK) {
      await handlePinGroupDefault(ctx, scopeKey);
      return true;
    }

    const selectedModel = resolveSelectedModel(ctx, callbackQuery.data);
    if (!selectedModel) {
      logger.error(`[ModelHandler] Unresolvable model callback: ${callbackQuery.data}`);
      clearActiveInlineMenu("model_select_invalid_callback", scopeKey);
      await ctx.answerCallbackQuery({ text: t("model.change_error_callback") }).catch(() => {});
      return true;
    }

    const modelInfo: ModelInfo = {
      ...selectedModel,
      variant: "default", // Reset to default when switching models
    };

    // The model belongs to the session: persist the switch in the backend so
    // every client (TUI, web) sees it. The bot stores nothing of its own.
    const session = getCurrentSession(scopeKey);

    if (!session) {
      clearActiveInlineMenu("model_select_no_session", scopeKey);
      await ctx
        .answerCallbackQuery({ text: t("model.no_session_callback"), show_alert: true })
        .catch(() => {});
      return true;
    }

    const applied = await writeSessionModel(session.id, modelInfo);

    if (!applied) {
      await ctx
        .answerCallbackQuery({ text: t("model.unavailable_callback"), show_alert: true })
        .catch(() => {});
      return true;
    }

    // Update keyboard manager state (may not be initialized if no session selected)
    keyboardManager.updateModel(modelInfo, scopeKey);

    // Refresh context limit for new model
    await pinnedMessageManager.refreshContextLimit(scopeKey);

    // Update Reply Keyboard with new model and context
    const currentAgent = await resolveProjectAgent(getStoredAgent(scopeKey), scopeKey);
    const contextInfo =
      pinnedMessageManager.getContextInfo(scopeKey) ??
      (pinnedMessageManager.getContextLimit(scopeKey) > 0
        ? { tokensUsed: 0, tokensLimit: pinnedMessageManager.getContextLimit(scopeKey) }
        : keyboardManager.getContextInfo(scopeKey));

    if (contextInfo) {
      keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit, scopeKey);
    }
    keyboardManager.updateAgent(currentAgent, scopeKey);

    const variantName = formatVariantForButton(modelInfo.variant || "default");
    const scope = getScopeFromKey(scopeKey);
    const keyboard = createMainKeyboard(
      currentAgent,
      modelInfo,
      contextInfo ?? undefined,
      variantName,
      scope?.context === SCOPE_CONTEXT.GROUP_GENERAL
        ? {
            contextFirst: true,
            contextLabel: t("keyboard.general_defaults"),
          }
        : undefined,
    );
    const displayName = formatModelForDisplay(modelInfo.providerID, modelInfo.modelID);
    const threadId = getScopeFromContext(ctx)?.threadId ?? null;

    clearActiveInlineMenu("model_selected", scopeKey);

    // Send confirmation message with updated keyboard
    await ctx.answerCallbackQuery({ text: t("model.changed_callback", { name: displayName }) });
    await ctx.reply(t("model.changed_message", { name: displayName }), {
      reply_markup: keyboard,
      ...getThreadSendOptions(threadId),
    });

    // Delete the inline menu message
    await ctx.deleteMessage().catch(() => {});

    return true;
  } catch (err) {
    clearActiveInlineMenu("model_select_error", getScopeKeyFromContext(ctx));
    logger.error("[ModelHandler] Error handling model select:", err);
    await ctx.answerCallbackQuery({ text: t("model.change_error_callback") }).catch(() => {});
    return false;
  }
}

/**
 * Build inline keyboard with favorite and recent models
 * @param currentModel Current model for highlighting
 * @returns InlineKeyboard with model selection buttons
 */
export async function buildModelSelectionMenu(
  currentModel?: ModelInfo,
  modelLists?: ModelSelectionLists,
): Promise<InlineKeyboard> {
  const lists = modelLists ?? (await getModelSelectionLists());
  const { keyboard } = buildModelSelectionMenuView(currentModel, lists);

  return keyboard;
}

function buildModelSelectionMenuView(
  currentModel?: ModelInfo,
  modelLists?: ModelSelectionLists,
  choices: CatalogModel[] = [],
): { keyboard: InlineKeyboard; choices: CatalogModel[] } {
  const keyboard = new InlineKeyboard();
  const lists = modelLists;

  if (!lists) {
    return { keyboard, choices };
  }

  const modelChoices: CatalogModel[] = [...lists.favorites, ...lists.recent];

  const addButton = (model: FavoriteModel, index: number, prefix: string): void => {
    const isActive =
      currentModel &&
      model.providerID === currentModel.providerID &&
      model.modelID === currentModel.modelID;

    // Inline buttons use full model ID without truncation
    const label = `${prefix} ${model.providerID}/${model.modelID}`;
    const labelWithCheck = isActive ? `✅ ${label}` : label;

    keyboard.text(labelWithCheck, formatModelPickCallback(index)).row();
  };

  lists.favorites.forEach((model, index) => addButton(model, index, "⭐"));
  lists.recent.forEach((model, index) =>
    addButton(model, lists.favorites.length + index, "🕘"),
  );

  keyboard.row().text(t("model.button.all_models"), MODEL_BROWSE_CALLBACK);

  return { keyboard, choices: modelChoices };
}

async function buildFavoritesMenuView(
  currentModel?: ModelInfo,
): Promise<{ text: string; keyboard: InlineKeyboard; choices: CatalogModel[] }> {
  const modelLists = await getModelSelectionLists();
  const { keyboard, choices } = buildModelSelectionMenuView(currentModel, modelLists);

  return {
    text: buildModelSelectionMenuText(modelLists),
    keyboard,
    choices,
  };
}

/**
 * Show model selection menu
 * @param ctx grammY context
 * @param rawFilter optional substring filter from `/models <filter>`
 */
export async function showModelSelectionMenu(
  ctx: Context,
  rawFilter?: string | null,
): Promise<void> {
  try {
    const filter = normalizeModelFilter(rawFilter);

    if (filter) {
      await openFilteredCatalog(ctx, filter);
      return;
    }

    const scopeKey = getScopeKeyFromContext(ctx);
    const currentModel = (await readScopeSessionModel(scopeKey)) ?? undefined;
    const { text, keyboard, choices } = await buildFavoritesMenuView(currentModel);

    await replyWithInlineMenu(ctx, {
      menuKind: "model",
      text,
      keyboard,
      metadata: { [MODEL_CHOICES_METADATA_KEY]: choices },
    });
  } catch (err) {
    logger.error("[ModelHandler] Error showing model menu:", err);
    await ctx.reply(
      t("model.menu.error"),
      getThreadSendOptions(getScopeFromContext(ctx)?.threadId ?? null),
    );
  }
}
