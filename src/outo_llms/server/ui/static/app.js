(() => {
  "use strict";

  const STORAGE_KEY = "outo_llms_session";
  const LEGACY_STORAGE_KEY = "outo_llms_api_key";
  const INFERENCE_KEYS_STORAGE_KEY = "outo_llms_keys";
  const SIGN_IN_MIGRATION_NOTICE = "Sign-in changed: please log in with your username and password (API keys are now only for inference).";
  const BLP_ANIM_DURATION = 100;
  const BLP_STAGGER_STEP = 40;
  const LIMIT_PERIODS = ["total", "monthly", "weekly", "five_hour"];
  const LIMIT_LABELS = {
    total: "Total",
    monthly: "Monthly",
    weekly: "Weekly",
    five_hour: "5-hour",
  };
  const migratedLegacyKey = removeLegacyApiKey();
  const elements = {
    tilingSpace: document.getElementById("tiling-space"),
    modalRoot: document.getElementById("modal-root"),
    nav: document.getElementById("main-nav"),
    toastStack: document.getElementById("toast-stack"),
    profileMenu: document.getElementById("profile-menu"),
    profileTrigger: document.getElementById("profile-trigger"),
    viewRoot: document.getElementById("view-root"),
  };

  const numberFormat = new Intl.NumberFormat(undefined);
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });

  const newViewState = () => ({
    status: "idle",
    data: null,
    error: null,
  });

  const state = {
    activeView: "models",
    renderedView: "",
    sessionToken: readStoredSession(),
    cachedInferenceKeys: readStoredInferenceKeys(),
    authNotice: "",
    notices: [],
    nextNoticeId: 1,
    userStatus: "idle",
    user: null,
    userError: null,
    workspaces: [],
    selectedWorkspaceName: "",
    currentWorkspaceName: "",
    selectedModelName: "",
    modelDetail: {
      ...newViewState(),
      requestId: 0,
    },
    views: {
      models: newViewState(),
      status: newViewState(),
      live: newViewState(),
    },
    workspaceData: {
      status: "idle",
      keysStatus: "idle",
      keys: null,
      keysError: null,
      usageStatus: "idle",
      usage: null,
      usageError: null,
      requestId: 0,
    },
    workspaceFormError: null,
    keyFormError: null,
    passwordFormError: null,
    busyAction: "",
    profileOpen: false,
    modal: null,
    noticeTimers: {},
    liveTimer: 0,
  };

  // Element-level identity tracking for Animation classes.
  // These maps live across renders so we can decide which classes
  // to apply (Enter on first mount, Exit on close) without
  // re-triggering animations on every render.
  const toastElements = new Map(); // id -> { element, isNew, isExiting }
  const profileMenuRendered = { open: false, hasContent: false, element: null };
  const modalRendered = { kind: null, identity: "", element: null };
  let firstMountHandled = false;

  class ApiError extends Error {
    constructor(message, status = 0, network = false) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.network = network;
    }
  }

  function removeLegacyApiKey() {
    try {
      if (window.localStorage.getItem(LEGACY_STORAGE_KEY) === null) {
        return false;
      }
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      return true;
    } catch (_error) {
      return false;
    }
  }

  function readStoredSession() {
    try {
      return window.localStorage.getItem(STORAGE_KEY) || "";
    } catch (_error) {
      return "";
    }
  }

  function storeSession(sessionToken) {
    try {
      if (sessionToken) {
        window.localStorage.setItem(STORAGE_KEY, sessionToken);
      } else {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch (_error) {
    }
  }

  function readStoredInferenceKeys() {
    try {
      const rawKeys = window.localStorage.getItem(INFERENCE_KEYS_STORAGE_KEY);
      if (!rawKeys) {
        return {};
      }
      const parsedKeys = JSON.parse(rawKeys);
      if (!isObject(parsedKeys) || Array.isArray(parsedKeys)) {
        return {};
      }
      const cachedKeys = {};
      Object.entries(parsedKeys).forEach(([keyId, plaintext]) => {
        if (keyId && typeof plaintext === "string" && plaintext.startsWith("outo_sk_")) {
          cachedKeys[keyId] = plaintext;
        }
      });
      return cachedKeys;
    } catch (_error) {
      return {};
    }
  }

  function storeInferenceKeys(cachedKeys) {
    try {
      window.localStorage.setItem(INFERENCE_KEYS_STORAGE_KEY, JSON.stringify(cachedKeys));
    } catch (_error) {
    }
  }

  function getCachedInferenceKey(keyId) {
    const plaintext = state.cachedInferenceKeys[String(keyId)] || "";
    return typeof plaintext === "string" && plaintext.startsWith("outo_sk_") ? plaintext : "";
  }

  function cacheInferenceKey(keyId, plaintext) {
    if (keyId === null || keyId === undefined || typeof plaintext !== "string" || !plaintext.startsWith("outo_sk_")) {
      return false;
    }
    const normalizedId = String(keyId);
    if (!normalizedId) {
      return false;
    }
    state.cachedInferenceKeys = {
      ...state.cachedInferenceKeys,
      [normalizedId]: plaintext,
    };
    storeInferenceKeys(state.cachedInferenceKeys);
    return true;
  }

  function removeCachedInferenceKey(keyId) {
    const normalizedId = String(keyId);
    if (!Object.prototype.hasOwnProperty.call(state.cachedInferenceKeys, normalizedId)) {
      return;
    }
    const cachedKeys = { ...state.cachedInferenceKeys };
    delete cachedKeys[normalizedId];
    state.cachedInferenceKeys = cachedKeys;
    storeInferenceKeys(cachedKeys);
  }

  function listedInferenceKeyIds(keys) {
    return new Set(
      (Array.isArray(keys) ? keys : [])
        .filter((key) => isObject(key) && key.id !== null && key.id !== undefined)
        .map((key) => String(key.id)),
    );
  }

  function cacheCreatedInferenceKeyFromList(plaintext, keys, knownKeyIds) {
    const candidates = (Array.isArray(keys) ? keys : []).filter(
      (key) => isObject(key)
        && key.id !== null
        && key.id !== undefined
        && !key.revoked
        && !knownKeyIds.has(String(key.id)),
    );
    return candidates.length === 1 ? cacheInferenceKey(candidates[0].id, plaintext) : false;
  }

  async function cacheCreatedInferenceKey(workspaceName, plaintext, knownKeyIds, listedKeys = null) {
    if (!workspaceName) {
      return;
    }
    if (cacheCreatedInferenceKeyFromList(plaintext, listedKeys, knownKeyIds)) {
      return;
    }
    try {
      const keys = await apiRequest(
        `/v1/workspaces/${encodeURIComponent(workspaceName)}/keys`,
        {},
        undefined,
        false,
      );
      cacheCreatedInferenceKeyFromList(plaintext, keys, knownKeyIds);
    } catch (_error) {
    }
  }

  function node(tagName, className = "", text = "") {
    const element = document.createElement(tagName);
    if (className) {
      element.className = className;
    }
    if (text) {
      element.textContent = text;
    }
    return element;
  }

  // Inline stroke icon in the FlatPlanet style: one 24px viewBox, no fill.
  function icon(className, shapes) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    setAttributes(svg, {
      class: className,
      viewBox: "0 0 24 24",
      width: "20",
      height: "20",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2.5",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    });
    shapes.forEach(([tagName, attributes]) => {
      svg.append(setAttributes(document.createElementNS("http://www.w3.org/2000/svg", tagName), attributes));
    });
    return svg;
  }

  function setAttributes(element, attributes) {
    Object.entries(attributes).forEach(([name, value]) => {
      if (value !== null && value !== undefined) {
        element.setAttribute(name, String(value));
      }
    });
    return element;
  }

  function clear(element) {
    while (element.firstChild) {
      element.removeChild(element.firstChild);
    }
  }

  function safeString(value, fallback = "—") {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
    return fallback;
  }

  function formatNumber(value) {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? numberFormat.format(number) : "0";
  }

  function formatDate(value) {
    if (typeof value !== "string" || !value) {
      return "—";
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : dateFormat.format(date);
  }

  function isObject(value) {
    return typeof value === "object" && value !== null;
  }

  function extractErrorMessage(payload, fallback) {
    if (!isObject(payload)) {
      return fallback;
    }
    const detail = isObject(payload.detail) ? payload.detail : null;
    const nestedError = detail && isObject(detail.error) ? detail.error : null;
    const error = isObject(payload.error) ? payload.error : null;
    const candidates = [
      error && error.message,
      nestedError && nestedError.message,
      detail && detail.message,
      payload.message,
    ];
    const message = candidates.find((candidate) => typeof candidate === "string" && candidate.trim());
    return message || fallback;
  }

  function extractLimitValue(limits, period) {
    if (!isObject(limits)) {
      return null;
    }
    const value = limits[period];
    return typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : null;
  }

  function normalizeLimits(limits) {
    const result = {};
    LIMIT_PERIODS.forEach((period) => {
      result[period] = extractLimitValue(limits, period);
    });
    return result;
  }

  function renderLimitChips(limits, emptyText = "No limits set") {
    const wrap = node("div", "fp-row fp-row--tight");
    const set = LIMIT_PERIODS.filter((period) => extractLimitValue(limits, period) !== null);
    if (!set.length) {
      wrap.append(node("span", "fp-text-sm fp-text-muted", emptyText));
      return wrap;
    }
    set.forEach((period) => {
      const value = extractLimitValue(limits, period);
      const chip = node("span", "fp-tag");
      chip.append(
        node("span", "fp-text-muted", LIMIT_LABELS[period]),
        node("span", "fp-text-mono", formatNumber(value)),
      );
      wrap.append(chip);
    });
    return wrap;
  }

  function limitsField(idPrefix, currentLimits) {
    const fieldset = node("fieldset", "fp-stack fp-stack--tight");
    LIMIT_PERIODS.forEach((period) => {
      const checkboxId = `${idPrefix}-${period}-enable`;
      const inputId = `${idPrefix}-${period}-value`;
      const current = extractLimitValue(currentLimits, period);

      const checkbox = node("input");
      setAttributes(checkbox, {
        type: "checkbox",
        id: checkboxId,
        name: checkboxId,
      });
      if (current !== null) {
        checkbox.checked = true;
      }

      const label = node("label", "fp-check");
      setAttributes(label, { for: checkboxId });
      label.append(checkbox, node("span", "fp-check__box"), node("span", "fp-check__label", LIMIT_LABELS[period]));

      const input = node("input", "fp-input");
      setAttributes(input, {
        type: "number",
        id: inputId,
        name: inputId,
        min: "1",
        step: "1",
        inputmode: "numeric",
        placeholder: current === null ? "Empty = clear" : String(current),
      });
      if (current !== null) {
        input.value = String(current);
      }

      const row = node("div", "app-limit-row");
      row.append(label, input);
      fieldset.append(row);
    });
    return fieldset;
  }

  function collectLimitsFromForm(form, idPrefix) {
    const result = {};
    LIMIT_PERIODS.forEach((period) => {
      const checkbox = form.elements[`${idPrefix}-${period}-enable`];
      if (!checkbox || !checkbox.checked) {
        return;
      }
      const input = form.elements[`${idPrefix}-${period}-value`];
      const raw = input && typeof input.value === "string" ? input.value.trim() : "";
      if (raw === "") {
        result[period] = null;
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
          throw new Error(`Enter a whole number >= 1 for the ${LIMIT_LABELS[period]} limit.`);
        }
        result[period] = num;
      }
    });
    return result;
  }

  async function readJson(response) {
    if (response.status === 204) {
      return null;
    }
    try {
      return await response.json();
    } catch (_error) {
      return null;
    }
  }

  async function apiRequest(path, options = {}, sessionOverride, manageUnauthorized = true) {
    const sessionToken = typeof sessionOverride === "string" ? sessionOverride : state.sessionToken;
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    if (sessionToken) {
      headers.Authorization = `Bearer ${sessionToken}`;
    }
    let response;
    try {
      response = await fetch(new URL(path, window.location.origin).toString(), {
        ...options,
        headers,
      });
    } catch (_error) {
      throw new ApiError("server unreachable", 0, true);
    }

    const payload = await readJson(response);
    const errorMessage = extractErrorMessage(payload, `Request failed with status ${response.status}.`);
    if (response.status === 401 && manageUnauthorized) {
      handleUnauthorized();
      throw new ApiError(errorMessage, 401);
    }
    if (!response.ok) {
      throw new ApiError(errorMessage, response.status);
    }
    return payload;
  }

  function handleUnauthorized() {
    state.sessionToken = "";
    storeSession("");
    state.authNotice = "Your session expired or is no longer valid. Log in again to continue.";
    state.userStatus = "idle";
    state.user = null;
    state.userError = null;
    state.workspaces = [];
    state.selectedWorkspaceName = "";
    state.currentWorkspaceName = "";
    resetModelDetail();
    state.workspaceData = {
      status: "idle",
      keysStatus: "idle",
      keys: null,
      keysError: null,
      usageStatus: "idle",
      usage: null,
      usageError: null,
      requestId: state.workspaceData.requestId + 1,
    };
    state.workspaceFormError = null;
    state.keyFormError = null;
    state.passwordFormError = null;
    state.busyAction = "";
    state.profileOpen = true;
    render();
  }

  function showNotice(message, tone = "info") {
    const id = state.nextNoticeId;
    state.nextNoticeId += 1;
    state.notices.push({ id, message, tone });
    renderToasts();
    if (state.noticeTimers[id]) {
      window.clearTimeout(state.noticeTimers[id]);
    }
    state.noticeTimers[id] = window.setTimeout(() => {
      removeNotice(id);
    }, 4500);
  }

  function removeNotice(id) {
    const entry = toastElements.get(id);
    if (!entry) {
      // Already gone.
      state.notices = state.notices.filter((notice) => notice.id !== id);
      return;
    }
    entry.isExiting = true;
    renderToasts();
    window.setTimeout(() => {
      state.notices = state.notices.filter((notice) => notice.id !== id);
      toastElements.delete(id);
      if (state.noticeTimers[id]) {
        window.clearTimeout(state.noticeTimers[id]);
        delete state.noticeTimers[id];
      }
      renderToasts();
    }, BLP_ANIM_DURATION);
  }

  function clearAllNotices() {
    Object.values(state.noticeTimers).forEach((timer) => window.clearTimeout(timer));
    state.noticeTimers = {};
    toastElements.clear();
    state.notices = [];
    renderToasts();
  }

  function applyAccountPayload(payload) {
    const rawWorkspaces = isObject(payload) && Array.isArray(payload.workspaces) ? payload.workspaces : [];
    state.workspaces = rawWorkspaces
      .filter((workspace) => isObject(workspace) && safeString(workspace.name, "") !== "")
      .map((workspace) => ({
        id: workspace.id,
        name: safeString(workspace.name, ""),
        created_at: safeString(workspace.created_at, ""),
        limits: normalizeLimits(workspace.limits),
      }));
    state.user = {
      user_id: isObject(payload) ? payload.user_id : null,
      username: safeString(isObject(payload) ? payload.username : "", "User"),
    };
    const apiWorkspace = isObject(payload)
      ? payload.workspace || payload.current_workspace || payload.workspace_name
      : "";
    if (typeof apiWorkspace === "string" && apiWorkspace) {
      state.currentWorkspaceName = apiWorkspace;
    }
    const selectedStillExists = state.workspaces.some(
      (workspace) => workspace.name === state.selectedWorkspaceName,
    );
    if (!selectedStillExists) {
      const contextWorkspace = state.workspaces.find(
        (workspace) => workspace.name === state.currentWorkspaceName,
      );
      state.selectedWorkspaceName = contextWorkspace?.name || state.workspaces[0]?.name || "";
    }
  }

  async function loadAccount() {
    if (!state.sessionToken || state.userStatus === "loading") {
      return null;
    }
    state.userStatus = "loading";
    state.userError = null;
    render();
    try {
      const payload = await apiRequest("/v1/account/me");
      applyAccountPayload(payload);
      state.userStatus = "ready";
      render();
      return payload;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return null;
      }
      state.userStatus = "error";
      state.userError = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      render();
      return null;
    }
  }

  function authGate(title, description) {
    const wrapper = node("div", "blp-window fp-empty fp-shadow-none");
    const mark = node("div", "fp-empty__icon");
    mark.append(icon("", [["rect", { x: "5", y: "11", width: "14", height: "9" }], ["path", { d: "M8 11V8a4 4 0 0 1 8 0v3" }]]));
    wrapper.append(mark);
    wrapper.append(
      node("p", "fp-kicker", "AUTHENTICATION REQUIRED"),
      node("h2", "fp-empty__title", title),
      node("p", "fp-empty__text", description),
    );
    const actions = node("div", "fp-row");
    actions.append(
      actionButton("Log in", "open-login", "fp-btn fp-btn--primary"),
      actionButton("Sign up", "open-signup", "fp-btn fp-btn--ghost"),
    );
    wrapper.append(actions);
    return wrapper;
  }

  function actionButton(label, action, className = "fp-btn fp-btn--ghost") {
    const button = node("button", className, label);
    setAttributes(button, { type: "button", "data-action": action });
    return button;
  }

  function pageHeader(eyebrow, title, description, action = null) {
    const header = node("div", "fp-row fp-row--between");
    const copy = node("div", "fp-stack fp-stack--tight");
    copy.append(node("p", "fp-kicker", eyebrow), node("h1", "fp-text-3xl", title), node("p", "fp-text-md fp-text-muted", description));
    header.append(copy);
    if (action) {
      header.append(action);
    }
    return header;
  }

  function loadingState(label) {
    const card = node("div", "fp-empty");
    const spinner = node("span", "fp-refresh");
    setAttributes(spinner, { role: "status", "aria-label": label });
    spinner.append(node("span", "fp-refresh__spinner"));
    card.append(spinner, node("span", "", label));
    return card;
  }

  function emptyState(title, description, action = null) {
    const card = node("div", "fp-empty");
    card.append(node("h3", "fp-empty__title", title), node("p", "fp-empty__text", description));
    if (action) {
      card.append(action);
    }
    return card;
  }

  function errorState(error, retryAction, title = "Could not load this view") {
    const card = node("div", "fp-empty");
    const alert = node("div", "fp-alert fp-alert--danger");
    const alertIcon = node("span", "fp-alert__icon");
    alertIcon.append(icon("", [["circle", { cx: "12", cy: "12", r: "9" }], ["path", { d: "M12 8v5M12 16h.01" }]]));
    const alertContent = node("div", "fp-alert__content");
    const heading = node("h3", "fp-alert__title", title);
    const message = error?.network
      ? "Server unreachable. Check that outo-llms is running on this LAN and try again."
      : safeString(error?.message, "The server returned an unexpected error.");
    alertContent.append(heading, node("p", "", message));
    alert.append(alertIcon, alertContent);
    card.append(alert);
    if (retryAction) {
      card.append(retryAction);
    }
    return card;
  }

  function retryButton(action, label = "Retry") {
    return actionButton(label, action, "fp-btn fp-btn--ghost fp-btn--sm");
  }

  function renderModels() {
    if (state.selectedModelName) {
      return renderModelDetail();
    }
    const view = state.views.models;
    const wrapper = node("div", "fp-stack");
    wrapper.append(
      pageHeader(
        "CATALOG",
        "Models",
        "Registered models available through the Anthropic Messages endpoint.",
        retryButton("retry-view", "Refresh"),
      ),
    );
    if (view.status === "loading" || view.status === "idle") {
      wrapper.append(loadingState("Loading models"));
      return wrapper;
    }
    if (view.status === "error") {
      wrapper.append(errorState(view.error, retryButton("retry-view")));
      return wrapper;
    }
    const models = Array.isArray(view.data) ? view.data : [];
    if (!models.length) {
      wrapper.append(
        emptyState(
          "No models registered",
          "Add a model from the command line to make it available here.",
        ),
      );
    } else {
      const card = node("div", "blp-window fp-card fp-card--flat");
      const tableWrap = node("div", "fp-table-wrap");
      const table = node("table", "fp-table");
      table.append(node("caption", "fp-sr-only", "Registered models"));
      const head = node("thead");
      const headRow = node("tr");
      headRow.append(node("th", "", "Model name"));
      head.append(headRow);
      const body = node("tbody");
      models.forEach((model) => {
        const modelName = safeString(isObject(model) ? model.id : "", "");
        const row = node("tr");
        const cell = node("td");
        if (modelName) {
          const select = actionButton(modelName, "select-model", "fp-btn fp-btn--sub fp-btn--sm");
          setAttributes(select, {
            "data-model-name": modelName,
            "aria-label": `View details for ${modelName}`,
          });
          cell.append(select);
        } else {
          cell.append(node("span", "fp-text-mono", "—"));
        }
        row.append(cell);
        body.append(row);
      });
      table.append(head, body);
      tableWrap.append(table);
      const tableBody = node("div", "fp-card__body fp-card__body--tight");
      tableBody.append(tableWrap);
      card.append(tableBody);
      wrapper.append(card);
    }
    const hint = node("p", "fp-text-sm fp-text-muted");
    hint.append(node("span", "fp-badge", "CLI only"), node("span", "", "Manage models with the CLI: "), node("code", "fp-code", "outo-llms models add|list|remove"));
    wrapper.append(hint);
    return wrapper;
  }

  function renderModelDetail() {
    const view = state.modelDetail;
    const wrapper = node("div", "fp-stack");
    wrapper.append(
      pageHeader(
        "CATALOG",
        "Model detail",
        "Inspect this registered model and copy a request example.",
        actionButton("Back to models", "back-models", "fp-btn fp-btn--ghost"),
      ),
    );
    if (view.status === "loading" || view.status === "idle") {
      wrapper.append(loadingState("Loading model details"));
      return wrapper;
    }
    if (view.status === "error") {
      const actions = node("div", "fp-row");
      actions.append(
        actionButton("Back to models", "back-models", "fp-btn fp-btn--ghost fp-btn--sm"),
        retryButton("retry-model-detail"),
      );
      const title = view.error instanceof ApiError && view.error.status === 404
        ? "Model not found"
        : "Could not load model details";
      wrapper.append(errorState(view.error, actions, title));
      return wrapper;
    }
    const model = isObject(view.data) ? view.data : null;
    const modelName = safeString(model?.name, "");
    if (!model || !modelName) {
      wrapper.append(
        emptyState(
          "Model details unavailable",
          "The server returned no details for this model.",
          actionButton("Back to models", "back-models", "fp-btn fp-btn--ghost fp-btn--sm"),
        ),
      );
      return wrapper;
    }

    const content = node("div", "fp-stack");
    const infoCard = node("section", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(node("p", "fp-kicker", "MODEL"), node("h2", "fp-card__title", modelName));
    const kind = safeString(model.kind, "unknown").toLowerCase();
    heading.append(headingCopy, node("span", "fp-badge fp-badge--accent", kind));
    const details = node("dl", "fp-kv");
    details.append(
      node("dt", "", "Source"),
      node("dd", "", safeString(model.source)),
      node("dt", "", "Registered"),
      node("dd", "", formatDate(model.created_at)),
    );
    const infoBody = node("div", "fp-card__body");
    infoBody.append(details);
    infoCard.append(heading, infoBody);
    content.append(infoCard, renderModelExamples(modelName));
    wrapper.append(content);
    return wrapper;
  }

  function renderModelExamples(modelName) {
    const section = node("section", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-stack fp-stack--tight");
    heading.append(
      node("h2", "fp-card__title", "Example requests"),
      node("p", "fp-text-sm fp-text-muted", "Copy a complete request and replace the placeholder API key."),
    );
    const examples = node("div", "fp-stack");
    modelRequestExamples(modelName).forEach((example) => {
      examples.append(renderRequestExample(example.title, example.snippet, example.streamingSnippet));
    });
    const sectionBody = node("div", "fp-card__body fp-stack");
    sectionBody.append(
      examples,
      node("p", "fp-text-sm fp-text-muted", "Replace outo_sk_... with an inference API key from your workspace."),
      node("p", "fp-text-sm fp-text-muted", "Streaming requests are served as Server-Sent Events (SSE); -N disables curl buffering.")
    );
    section.append(heading, sectionBody);
    return section;
  }

  function modelRequestExamples(modelName) {
    const origin = window.location.origin;
    const modelLiteral = JSON.stringify(modelName);
    const baseUrlLiteral = JSON.stringify(origin);
    const requestBody = JSON.stringify({
      model: modelName,
      max_tokens: 1024,
      messages: [{ role: "user", content: "Hello!" }],
    });
    return [
      {
        title: "curl",
        snippet: `curl -s ${origin}/v1/messages \\\n  -H "Authorization: Bearer outo_sk_..." \\\n  -H "Content-Type: application/json" \\\n  -d '${requestBody}'`,
        streamingSnippet: `curl -sN ${origin}/v1/messages \\\n  -H "Authorization: Bearer outo_sk_..." \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": ${modelLiteral}, "max_tokens": 1024, "stream": true, "messages": [{"role": "user", "content": "Hello!"}]}'`,
      },
      {
        title: "Python",
        snippet: `from anthropic import Anthropic\n\nclient = Anthropic(base_url=${baseUrlLiteral}, auth_token="outo_sk_...")\nresp = client.messages.create(\n    model=${modelLiteral},\n    max_tokens=1024,\n    messages=[{"role": "user", "content": "Hello!"}],\n)\nprint(resp.content[0].text)`,
        streamingSnippet: `with client.messages.stream(\n    model=${modelLiteral},\n    max_tokens=1024,\n    messages=[{"role": "user", "content": "Hello!"}],\n) as stream:\n    for text in stream.text_stream:\n        print(text, end="")`,
      },
      {
        title: "Node.js",
        snippet: `import Anthropic from "@anthropic-ai/sdk";\n\nconst client = new Anthropic({ baseURL: ${baseUrlLiteral}, authToken: "outo_sk_..." });\nconst resp = await client.messages.create({\n  model: ${modelLiteral},\n  max_tokens: 1024,\n  messages: [{ role: "user", content: "Hello!" }],\n});\nconsole.log(resp.content[0].text);`,
        streamingSnippet: `const stream = client.messages.stream({\n  model: ${modelLiteral},\n  max_tokens: 1024,\n  messages: [{ role: "user", content: "Hello!" }],\n});\nstream.on("text", (text) => process.stdout.write(text));`,
      },
    ];
  }

  function renderRequestExample(title, snippet, streamingSnippet) {
    const card = node("article", "blp-window fp-card fp-card--flat request-example");
    const heading = node("div", "fp-card__header");
    const copy = actionButton("Copy", "copy-snippet", "fp-btn fp-btn--ghost fp-btn--sm");
    setAttributes(copy, { "aria-label": `Copy ${title} example request` });
    heading.append(node("h3", "fp-card__title", title), copy);

    const mainBlock = node("div", "request-example__snippet fp-stack fp-stack--tight");
    const mainPre = node("pre", "fp-code-block");
    mainPre.append(node("code", "request-example__code", snippet));
    mainBlock.append(mainPre);

    const streamingBlock = node("div", "request-example__snippet request-example__snippet--streaming fp-stack fp-stack--tight");
    const streamingSubHeading = node("div", "fp-row fp-row--between");
    const streamingLabel = node("p", "fp-kicker", "Streaming");
    const streamingCopy = actionButton("Copy", "copy-snippet", "fp-btn fp-btn--ghost fp-btn--sm");
    setAttributes(streamingCopy, { "aria-label": `Copy streaming ${title} example` });
    streamingSubHeading.append(streamingLabel, streamingCopy);
    const streamingPre = node("pre", "fp-code-block");
    streamingPre.append(node("code", "request-example__code", streamingSnippet));
    streamingBlock.append(streamingSubHeading, streamingPre);

    const cardBody = node("div", "fp-card__body fp-stack fp-stack--tight");
    cardBody.append(mainBlock, streamingBlock);
    card.append(heading, cardBody);
    return card;
  }

  function resetModelDetail() {
    state.selectedModelName = "";
    state.modelDetail = {
      ...newViewState(),
      requestId: state.modelDetail.requestId + 1,
    };
  }

  function openModelDetail(modelName) {
    if (!modelName) {
      return;
    }
    state.selectedModelName = modelName;
    state.modelDetail = {
      ...newViewState(),
      requestId: state.modelDetail.requestId + 1,
    };
    render();
    loadModelDetail();
  }

  async function loadModelDetail() {
    const modelName = state.selectedModelName;
    if (!state.sessionToken || !modelName || state.modelDetail.status === "loading") {
      return;
    }
    const requestId = state.modelDetail.requestId + 1;
    state.modelDetail = {
      status: "loading",
      data: null,
      error: null,
      requestId,
    };
    render();
    try {
      const payload = await apiRequest(`/v1/models/${encodeURIComponent(modelName)}`);
      if (requestId !== state.modelDetail.requestId || state.selectedModelName !== modelName) {
        return;
      }
      state.modelDetail.data = payload;
      state.modelDetail.status = "ready";
      render();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      if (requestId !== state.modelDetail.requestId || state.selectedModelName !== modelName) {
        return;
      }
      state.modelDetail.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      state.modelDetail.status = "error";
      render();
    }
  }

  function renderWorkspaces() {
    const wrapper = node("div", "fp-stack");
    wrapper.append(
      pageHeader(
        "ORGANIZATION",
        "Workspaces",
        "Keep inference keys, requests, and usage scoped to the work you are shipping.",
      ),
    );
    const layout = node("div", "app-split");
    layout.append(renderWorkspaceSidebar(), renderWorkspaceDetail());
    wrapper.append(layout);
    return wrapper;
  }

  function renderWorkspaceSidebar() {
    const sidebar = node("aside", "blp-window fp-card fp-card--flat");
    const body = node("div", "fp-card__body fp-stack");
    const heading = node("div", "fp-row fp-row--between");
    heading.append(node("div", "fp-card__title", "Your workspaces"), node("span", "fp-badge", formatNumber(state.workspaces.length)));
    body.append(heading);
    const list = node("div", "fp-list");
    if (!state.workspaces.length) {
      list.append(node("p", "fp-text-sm fp-text-muted", "No workspaces yet."));
    } else {
      state.workspaces.forEach((workspace) => {
        const item = node("button", "fp-list__item app-list-button");
        if (workspace.name === state.selectedWorkspaceName) {
          item.classList.add("fp-sub--accent");
        }
        setAttributes(item, {
          type: "button",
          "data-action": "select-workspace",
          "data-workspace-name": workspace.name,
          "aria-current": workspace.name === state.selectedWorkspaceName ? "true" : "false",
        });
        const itemCopy = node("span", "fp-list__content");
        const name = node("span", "fp-list__title", workspace.name);
        const metaText = workspace.name === state.currentWorkspaceName ? "Usage context" : formatDate(workspace.created_at);
        itemCopy.append(name, node("span", "fp-list__meta", metaText));
        item.append(itemCopy);
        list.append(item);
      });
    }
    body.append(list, node("div", "fp-divider"), createWorkspaceForm());
    sidebar.append(body);
    return sidebar;
  }

  function createWorkspaceForm() {
    const form = node("form", "fp-stack");
    setAttributes(form, { "data-form": "create-workspace", novalidate: "" });
    const heading = node("div", "fp-text-xs fp-text-uppercase fp-text-muted", "Create workspace");
    const field = formField("workspace-name", "Name", "e.g. experiments", "text", true, 64);
    const submit = node("button", "fp-btn fp-btn--primary fp-btn--block", state.busyAction === "create-workspace" ? "Creating\u2026" : "Create workspace");
    setAttributes(submit, { type: "submit", disabled: state.busyAction === "create-workspace" ? "" : null });
    form.append(heading, field, submit);
    if (state.workspaceFormError) {
      form.append(formError(state.workspaceFormError));
    }
    return form;
  }

  function renderWorkspaceDetail() {
    const detail = node("section");
    const selected = state.workspaces.find((workspace) => workspace.name === state.selectedWorkspaceName);
    if (!selected) {
      detail.append(emptyState("Select a workspace", "Choose a workspace from the list to manage its inference keys and usage."));
      return detail;
    }
    const header = node("div", "fp-stack fp-stack--tight");
    const copy = node("div");
    copy.append(node("p", "fp-kicker", "WORKSPACE"), node("h2", "fp-text-xl", selected.name), node("p", "fp-text-sm fp-text-muted", `Created ${formatDate(selected.created_at)}`));
    header.append(copy);
    detail.append(header, renderWorkspaceLimitsCard(selected), renderKeysCard(selected.name), renderUsageCard());
    return detail;
  }

  function renderWorkspaceLimitsCard(workspace) {
    const card = node("div", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(
      node("p", "fp-kicker", "QUOTAS"),
      node("h3", "fp-card__title", "Workspace token limits"),
      node("p", "fp-text-sm fp-text-muted", "Tokens counted across every inference call in this workspace. Unset periods are unlimited."),
    );
    const edit = actionButton("Edit limits", "edit-workspace-limits", "fp-btn fp-btn--ghost fp-btn--sm");
    setAttributes(edit, { "data-workspace-name": workspace.name });
    heading.append(headingCopy, edit);
    const cardBody = node("div", "fp-card__body");
    cardBody.append(renderLimitChips(workspace.limits, "No workspace limits set"));
    card.append(heading, cardBody);
    return card;
  }

  function renderKeysCard(workspaceName) {
    const card = node("div", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(
      node("p", "fp-kicker", "ACCESS"),
      node("h3", "fp-card__title", "Inference API keys"),
      node("p", "fp-text-sm fp-text-muted", "Use these keys as Bearer tokens for /v1/messages and other inference endpoints."),
      node("p", "fp-text-sm fp-text-muted", "Keys you created in this browser can be copied again; keys created elsewhere were shown once."),
    );
    heading.append(headingCopy);
    card.append(heading);
    const cardBody = node("div", "fp-card__body fp-stack");

    const data = state.workspaceData;
    if (data.keysStatus === "loading" || data.keysStatus === "idle") {
      cardBody.append(loadingState("Loading inference API keys"));
    } else if (data.keysStatus === "error") {
      cardBody.append(errorState(data.keysError, retryButton("retry-workspace", "Retry keys"), "Could not load inference API keys"));
    } else {
      const keys = Array.isArray(data.keys) ? data.keys : [];
      if (!keys.length) {
        cardBody.append(emptyState("No inference API keys in this workspace", "Create an inference key for a local app or integration."));
      } else {
        cardBody.append(renderKeysTable(keys));
      }
    }
    cardBody.append(node("div", "fp-divider"), createKeyForm(workspaceName));
    card.append(cardBody);
    return card;
  }

  function renderKeysTable(keys) {
    const wrap = node("div", "fp-table-wrap");
    const table = node("table", "fp-table");
    table.append(node("caption", "fp-sr-only", "Workspace inference API keys"));
    const head = node("thead");
    const row = node("tr");
    ["Label", "Created", "Status", "Limits", ""].forEach((label) => row.append(node("th", "", label)));
    head.append(row);
    const body = node("tbody");
    keys.forEach((key) => {
      const item = node("tr");
      const label = safeString(isObject(key) ? key.label : "", "Unlabeled key");
      const id = isObject(key) ? key.id : "";
      const revoked = Boolean(isObject(key) && key.revoked);
      const cachedKey = getCachedInferenceKey(id);
      const status = node("span", revoked ? "fp-badge fp-badge--neutral fp-badge--dot" : "fp-badge fp-badge--success fp-badge--dot", revoked ? "Revoked" : "Active");
      const keyCell = node("td");
      keyCell.append(node("span", "fp-text-mono", label));
      if (cachedKey) {
        const copy = actionButton("Copy key", "copy-cached-key", "fp-btn fp-btn--sub fp-btn--sm");
        setAttributes(copy, {
          "data-key-id": id,
          "aria-label": `Copy ${label} inference API key`,
        });
        keyCell.append(copy);
      } else {
        keyCell.append(node("span", "fp-text-xs fp-text-muted", "Shown once at creation. Lost it? Revoke and recreate."));
      }
      const limitsCell = node("td");
      limitsCell.append(renderLimitChips(isObject(key) ? key.limits : null, "—"));
      const actionCell = node("td");
      const actionRow = node("div", "fp-row fp-row--tight");
      if (!revoked) {
        const edit = actionButton("Edit limits", "edit-key-limits", "fp-btn fp-btn--ghost fp-btn--sm");
        setAttributes(edit, {
          "data-key-id": id,
          "data-workspace-name": state.selectedWorkspaceName,
          "aria-label": `Edit limits for ${label}`,
        });
        actionRow.append(edit);
        const revoke = actionButton("Revoke", "revoke-key", "fp-btn fp-btn--danger fp-btn--sm");
        setAttributes(revoke, { "data-key-id": id, "data-workspace-name": state.selectedWorkspaceName });
        actionRow.append(revoke);
      } else {
        actionRow.append(node("span", "fp-text-sm fp-text-muted", "\u2014"));
      }
      actionCell.append(actionRow);
      item.append(keyCell, node("td", "", formatDate(isObject(key) ? key.created_at : "")), node("td", "", status), limitsCell, actionCell);
      body.append(item);
    });
    table.append(head, body);
    wrap.append(table);
    return wrap;
  }

  function createKeyForm(workspaceName) {
    const form = node("form", "fp-stack");
    setAttributes(form, { "data-form": "create-key", novalidate: "" });
    const heading = node("div", "fp-text-xs fp-text-uppercase fp-text-muted", "Create inference key");
    const field = formField("key-label", "Label", "Optional", "text", false, 120);
    const limitsHeading = node("p", "fp-field__label", "Token limits (optional)");
    const limits = limitsField("key-limit", null);
    const submit = node("button", "fp-btn fp-btn--secondary fp-btn--block", state.busyAction === "create-key" ? "Issuing\u2026" : "Create inference key");
    setAttributes(submit, { type: "submit", disabled: state.busyAction === "create-key" ? "" : null, "data-workspace-name": workspaceName });
    form.append(heading, field, limitsHeading, limits, submit);
    if (state.keyFormError) {
      form.append(formError(state.keyFormError));
    }
    return form;
  }

  function formField(
    id,
    labelText,
    placeholder,
    type = "text",
    required = false,
    maxLength = null,
    minLength = null,
    autocomplete = "off",
  ) {
    const field = node("label", "fp-field");
    field.append(node("span", "fp-field__label", labelText));
    const input = node("input", "fp-input");
    setAttributes(input, {
      id,
      name: id,
      type,
      placeholder,
      required: required ? "" : null,
      maxlength: maxLength,
      minlength: minLength,
      autocomplete,
    });
    field.append(input);
    return field;
  }

  function formError(error) {
    const message = error?.network
      ? "Server unreachable. Check the connection and try again."
      : safeString(error?.message, "Please check the form and try again.");
    return node("p", "fp-field__error", message);
  }

  function renderUsageCard() {
    const card = node("div", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const copy = node("div");
    copy.append(node("p", "fp-kicker", "METERING"), node("h3", "fp-card__title", "Usage summary"), node("p", "fp-text-sm fp-text-muted", "Totals returned for the current workspace context."));
    heading.append(copy);
    card.append(heading);
    const cardBody = node("div", "fp-card__body fp-stack");
    card.append(cardBody);
    const data = state.workspaceData;
    if (data.usageStatus === "loading" || data.usageStatus === "idle") {
      cardBody.append(loadingState("Loading usage"));
      return card;
    }
    if (data.usageStatus === "error") {
      cardBody.append(errorState(data.usageError, retryButton("retry-workspace", "Retry usage"), "Could not load usage"));
      return card;
    }
    const usage = isObject(data.usage) ? data.usage : {};
    const summary = node("div", "fp-grid fp-grid--2");
    summary.append(metric("Requests", formatNumber(usage.total_requests)), metric("Total tokens", formatNumber(usage.total_tokens)));
    cardBody.append(node("p", "fp-text-sm fp-text-muted", `Usage workspace: ${safeString(usage.workspace, "Unavailable")}`), summary);
    const models = Array.isArray(usage.by_model) ? usage.by_model : [];
    if (models.length) {
      const tableWrap = node("div", "fp-table-wrap");
      const table = node("table", "fp-table");
      table.append(node("caption", "fp-sr-only", "Usage by model"));
      const head = node("thead");
      const row = node("tr");
      ["Model", "Requests", "Prompt", "Completion", "Tokens"].forEach((label) => row.append(node("th", "", label)));
      head.append(row);
      const body = node("tbody");
      models.forEach((model) => {
        const modelRow = node("tr");
        modelRow.append(
          node("td", "fp-text-mono", safeString(model?.model)),
          node("td", "fp-table__num", formatNumber(model?.requests)),
          node("td", "fp-table__num", formatNumber(model?.prompt_tokens)),
          node("td", "fp-table__num", formatNumber(model?.completion_tokens)),
          node("td", "fp-table__num", formatNumber(model?.total_tokens)),
        );
        body.append(modelRow);
      });
      table.append(head, body);
      tableWrap.append(table);
      cardBody.append(tableWrap);
    } else {
      cardBody.append(node("p", "fp-text-sm fp-text-muted", "No model usage recorded yet."));
    }
    return card;
  }

  function metric(label, value) {
    const item = node("div", "fp-stat");
    item.append(node("span", "fp-stat__label", label), node("strong", "fp-stat__value", value));
    return item;
  }

  async function loadWorkspaceData() {
    const workspaceName = state.selectedWorkspaceName;
    if (!state.sessionToken || !workspaceName || state.workspaceData.status === "loading") {
      return;
    }
    const requestId = state.workspaceData.requestId + 1;
    state.workspaceData = {
      status: "loading",
      keysStatus: "loading",
      keys: null,
      keysError: null,
      usageStatus: "loading",
      usage: null,
      usageError: null,
      requestId,
    };
    state.workspaceFormError = null;
    state.keyFormError = null;
    render();
    const encodedName = encodeURIComponent(workspaceName);
    const results = await Promise.allSettled([
      apiRequest(`/v1/workspaces/${encodedName}/keys`),
      apiRequest("/v1/usage"),
    ]);
    if (requestId !== state.workspaceData.requestId || state.selectedWorkspaceName !== workspaceName) {
      return;
    }
    const keysResult = results[0];
    const usageResult = results[1];
    if (keysResult.status === "fulfilled") {
      state.workspaceData.keysStatus = "ready";
      state.workspaceData.keys = Array.isArray(keysResult.value) ? keysResult.value : [];
    } else {
      state.workspaceData.keysStatus = "error";
      state.workspaceData.keysError = keysResult.reason instanceof ApiError ? keysResult.reason : new ApiError("server unreachable", 0, true);
    }
    if (usageResult.status === "fulfilled") {
      state.workspaceData.usageStatus = "ready";
      state.workspaceData.usage = usageResult.value;
      if (isObject(usageResult.value) && typeof usageResult.value.workspace === "string") {
        state.currentWorkspaceName = usageResult.value.workspace;
      }
    } else {
      state.workspaceData.usageStatus = "error";
      state.workspaceData.usageError = usageResult.reason instanceof ApiError ? usageResult.reason : new ApiError("server unreachable", 0, true);
    }
    if (state.workspaceData.keysStatus === "ready" && state.workspaceData.usageStatus === "ready") {
      state.workspaceData.status = "ready";
    } else {
      state.workspaceData.status = "error";
    }
    if (results.some((result) => result.status === "rejected" && result.reason instanceof ApiError && result.reason.status === 401)) {
      return;
    }
    render();
  }

  function renderStatus() {
    const view = state.views.status;
    const wrapper = node("div", "fp-stack");
    wrapper.append(
      pageHeader(
        "OPERATIONS",
        "Server status",
        "A live snapshot of the API server, active engine, and managed resources.",
        retryButton("retry-view", "Refresh"),
      ),
    );
    if (view.status === "loading" || view.status === "idle") {
      wrapper.append(loadingState("Loading server status"));
      return wrapper;
    }
    if (view.status === "error") {
      wrapper.append(errorState(view.error, retryButton("retry-view")));
      return wrapper;
    }
    const payload = isObject(view.data) ? view.data : {};
    const server = isObject(payload.server) ? payload.server : {};
    const engine = isObject(payload.engine) ? payload.engine : {};
    const counts = isObject(payload.counts) ? payload.counts : {};
    const version = safeString(payload.version, "Unknown");
    const intro = node("div", "fp-stat");
    intro.append(node("span", "fp-stat__label", "API version"), node("strong", "fp-stat__value", version));
    wrapper.append(intro);

    const grid = node("div", "fp-grid fp-grid--3");
    grid.append(
      statusCard("Server", "NETWORK", [
        ["Host", server.host],
        ["Port", server.port],
        ["HTTPS", renderBooleanValue(server.https, "Enabled", "Disabled")],
        ["Domain", server.domain],
      ]),
      engineStatusCard(engine),
      statusCard("Resources", "INVENTORY", [
        ["Users", formatNumber(counts.users)],
        ["Workspaces", formatNumber(counts.workspaces)],
        ["Models", formatNumber(counts.models)],
      ]),
    );
    wrapper.append(grid);
    return wrapper;
  }

  function statusCard(title, eyebrow, fields) {
    const card = node("div", "blp-window fp-card fp-card--flat");
    const cardBody = node("div", "fp-card__body fp-stack");
    card.append(cardBody);
    cardBody.append(node("p", "fp-kicker", eyebrow), node("h2", "fp-card__title", title));
    const list = node("dl", "fp-kv");
    fields.forEach(([label, value]) => {
      const term = node("dt", "", label);
      const definition = node("dd", "");
      if (value instanceof HTMLElement) {
        definition.append(value);
      } else {
        definition.textContent = safeString(value);
      }
      list.append(term, definition);
    });
    cardBody.append(list);
    return card;
  }

  function engineStatusCard(engine) {
    const card = statusCard("Engine", "RUNTIME", [
      ["Engine", engine.engine],
      ["Installed", renderBooleanValue(engine.installed, "Ready", "Not installed")],
      ["PID", engine.pid],
      ["Model", engine.model],
      ["Port", engine.port],
      ["Base URL", engine.base_url],
    ]);
    const running = node("div", "fp-row");
    running.append(node("span", "fp-text-sm fp-text-muted", "Process"), statusBadge(Boolean(engine.running), "Running", "Stopped"));
    const cardBody = card.querySelector(".fp-card__body");
    cardBody.insertBefore(running, cardBody.querySelector(".fp-kv"));
    return card;
  }

  function renderBooleanValue(value, positive, negative) {
    return statusBadge(Boolean(value), positive, negative);
  }

  function statusBadge(value, positive, negative) {
    return node("span", value ? "fp-badge fp-badge--success fp-badge--dot" : "fp-badge fp-badge--neutral fp-badge--dot", value ? positive : negative);
  }

  async function loadView(viewName) {
    if (!state.sessionToken || !state.views[viewName] || state.views[viewName].status === "loading") {
      return;
    }
    const view = state.views[viewName];
    view.status = "loading";
    view.error = null;
    render();
    try {
      let payload;
      if (viewName === "models") {
        payload = await apiRequest("/v1/models");
        view.data = isObject(payload) ? (Array.isArray(payload.data) ? payload.data : []) : [];
      } else if (viewName === "live") {
        payload = await apiRequest("/v1/live");
        view.data = isObject(payload) && !Array.isArray(payload) ? payload : null;
      } else {
        payload = await apiRequest("/v1/status");
        view.data = payload;
      }
      view.status = "ready";
      render();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      view.status = "error";
      view.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      render();
    }
  }

  function renderPasswordCard() {
    const card = node("div", "blp-window fp-card fp-card--flat");
    const cardBody = node("div", "fp-card__body fp-stack");
    card.append(cardBody);
    cardBody.append(
      node("p", "fp-kicker", "SECURITY"),
      node("h2", "fp-card__title", "Change password"),
      node("p", "fp-text-sm fp-text-muted", "Use at least 8 characters for your new password."),
    );
    const form = node("form", "fp-stack");
    setAttributes(form, { "data-form": "change-password", novalidate: "" });
    form.append(
      formField("current_password", "Current password", "Enter current password", "password", true, 256, 8, "current-password"),
      formField("new_password", "New password", "At least 8 characters", "password", true, 256, 8, "new-password"),
      formField("confirm_password", "Confirm new password", "Enter the new password again", "password", true, 256, 8, "new-password"),
    );
    const busy = state.busyAction === "change-password";
    const submit = node("button", "fp-btn fp-btn--primary fp-btn--block", busy ? "Changing\u2026" : "Change password");
    setAttributes(submit, { type: "submit", disabled: busy ? "" : null });
    form.append(submit);
    if (state.passwordFormError) {
      form.append(formError(state.passwordFormError));
    }
    cardBody.append(form);
    return card;
  }

  function renderProfile() {
    const wrapper = node("div", "fp-stack");
    wrapper.append(pageHeader("ACCOUNT", "Profile", "Manage your account identity, workspaces, and password."));
    if (state.userStatus === "loading" || state.userStatus === "idle") {
      wrapper.append(loadingState("Loading profile"));
      return wrapper;
    }
    if (state.userStatus === "error") {
      wrapper.append(errorState(state.userError, actionButton("Retry profile", "retry-profile")));
      return wrapper;
    }
    const user = state.user || {};
    const content = node("div", "fp-grid fp-grid--2");
    const identity = node("div", "blp-window fp-card fp-card--flat");
    const identityBody = node("div", "fp-card__body fp-stack");
    identity.append(identityBody);
    identityBody.append(node("p", "fp-kicker", "IDENTITY"), node("h2", "fp-card__title", safeString(user.username, "User")));
    const identityList = node("dl", "fp-kv");
    identityList.append(node("dt", "", "Username"), node("dd", "", safeString(user.username, "User")), node("dt", "", "User ID"), node("dd", "", safeString(user.user_id)));
    identityBody.append(identityList);

    const workspaceCard = node("div", "blp-window fp-card fp-card--flat");
    const workspaceBody = node("div", "fp-card__body fp-stack");
    workspaceCard.append(workspaceBody);
    const workspaceHeading = node("div", "fp-card__header");
    workspaceHeading.append(node("div", "fp-card__title", "Your workspaces"), node("span", "fp-badge", formatNumber(state.workspaces.length)));
    workspaceBody.append(node("p", "fp-kicker", "ACCESS"), workspaceHeading);
    const workspaceList = node("ul", "fp-list");
    if (!state.workspaces.length) {
      workspaceList.append(node("li", "fp-text-sm fp-text-muted", "No workspaces available."));
    } else {
      state.workspaces.forEach((workspace) => {
        const item = node("li", "fp-list__item");
        const copy = node("div", "fp-list__content");
        copy.append(node("strong", "fp-list__title", workspace.name), node("span", "fp-list__meta", `Created ${formatDate(workspace.created_at)}`));
        item.append(copy);
        workspaceList.append(item);
      });
    }
    workspaceBody.append(workspaceList);

    content.append(identity, workspaceCard, renderPasswordCard());
    wrapper.append(content);
    return wrapper;
  }

  function render() {
    elements.nav.querySelectorAll(".fp-navbar__link").forEach((tab) => {
      tab.setAttribute(
        "aria-selected",
        tab.dataset.view === state.activeView ? "true" : "false"
      );
      tab.classList.toggle("is-active", tab.dataset.view === state.activeView);
    });
    elements.viewRoot.classList.toggle(
      "view-root--refresh",
      state.renderedView === state.activeView
    );
    renderToasts();
    renderView();
    renderProfileMenu();
    renderModal();
    updateLivePolling();
    applyFirstMountStagger();
    state.renderedView = state.activeView;
  }

  function renderView() {
    clear(elements.viewRoot);
    elements.viewRoot.setAttribute("role", "tabpanel");
    elements.viewRoot.setAttribute("aria-label", state.activeView === "status" ? "Server status" : `${state.activeView} view`);
    if (!state.sessionToken) {
      const titles = {
        models: "See your model catalog",
        workspaces: "Your work, in one place",
        status: "Connect to your server",
        live: "Watch your server in real time",
        profile: "Welcome to outo-llms",
      };
      const title = titles[state.activeView] || titles.models;
      elements.viewRoot.append(authGate(title, "Log in with your username and password, or sign up for an account."));
      return;
    }
    if (state.userStatus === "error") {
      elements.viewRoot.append(errorState(state.userError, actionButton("Retry connection", "retry-account"), "Could not reach the account endpoint"));
      return;
    }
    if (state.activeView === "models") {
      elements.viewRoot.append(renderModels());
    } else if (state.activeView === "workspaces") {
      if (state.userStatus === "loading" || state.userStatus === "idle") {
        elements.viewRoot.append(loadingState("Loading workspaces"));
      } else {
        elements.viewRoot.append(renderWorkspaces());
      }
    } else if (state.activeView === "status") {
      elements.viewRoot.append(renderStatus());
    } else if (state.activeView === "live") {
      elements.viewRoot.append(renderLive());
    } else {
      elements.viewRoot.append(renderProfile());
    }
  }

  function renderToasts() {
    if (!elements.toastStack) {
      return;
    }
    const activeIds = new Set(state.notices.map((notice) => notice.id));
    // Remove toast elements that are no longer in state nor exiting.
    toastElements.forEach((entry, id) => {
      if (!activeIds.has(id) && !entry.isExiting) {
        entry.element.remove();
        toastElements.delete(id);
      }
    });
    state.notices.forEach((notice) => {
      let entry = toastElements.get(notice.id);
      if (!entry) {
        const el = node("div", `fp-toast fp-toast--${notice.tone}`);
        el.dataset.noticeId = String(notice.id);
        el.setAttribute("role", "status");
        const toastIcon = node("span", "fp-toast__icon");
        toastIcon.append(
          notice.tone === "success"
            ? icon("", [["path", { d: "M20 6L9 17l-5-5" }]])
            : icon("", [["circle", { cx: "12", cy: "12", r: "9" }], ["path", { d: "M12 16v-4M12 8h.01" }]]),
        );
        const toastContent = node("span", "fp-toast__content");
        toastContent.append(node("span", "toast__message", notice.message));
        el.append(toastIcon, toastContent);
        elements.toastStack.append(el);
        // First mount: trigger Enter on next frame so the animation starts
        // after the element is in the layout.
        entry = { element: el, isNew: true, isExiting: false };
        toastElements.set(notice.id, entry);
        requestAnimationFrame(() => {
          el.classList.add("blp-enter");
        });
      } else {
        // Only update message text if the message changed (e.g., re-same-id).
        const messageEl = entry.element.querySelector(".toast__message");
        if (messageEl && messageEl.textContent !== notice.message) {
          messageEl.textContent = notice.message;
        }
      }
      if (entry.isExiting) {
        entry.element.classList.add("blp-exit");
      } else {
        entry.element.classList.remove("blp-exit");
      }
    });
  }

  function renderProfileMenu() {
    const menu = elements.profileMenu;
    const trigger = elements.profileTrigger;
    if (!state.profileOpen) {
      // Closing: if we've ever opened, keep the element mounted for the exit animation.
      trigger.setAttribute("aria-expanded", "false");
      menu.parentElement?.classList.remove("is-open");
      if (profileMenuRendered.open) {
        profileMenuRendered.open = false;
        clear(menu);
        menu.classList.remove("blp-enter");
        menu.classList.add("blp-exit");
        menu.hidden = false;
        window.setTimeout(() => {
          if (state.profileOpen) {
            // Reopened during exit; cancel.
            menu.classList.remove("blp-exit");
            profileMenuRendered.open = true;
            return;
          }
          menu.classList.remove("blp-exit");
          menu.hidden = true;
          profileMenuRendered.hasContent = false;
        }, BLP_ANIM_DURATION);
      } else {
        menu.classList.remove("blp-enter", "blp-exit");
        menu.hidden = true;
        profileMenuRendered.hasContent = false;
      }
      return;
    }

    // Opening: cancel any pending exit, then render content.
    menu.classList.remove("blp-exit");
    menu.hidden = false;
    menu.parentElement?.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    const avatar = trigger.querySelector(".profile-trigger__avatar");
    const username = state.user?.username;
    if (avatar) {
      avatar.textContent = username ? username.slice(0, 1).toUpperCase() : "?";
    }
    clear(menu);
    const menuHeader = node("div", "fp-dropdown__label");
    menuHeader.append(node("span", "", state.sessionToken ? "SIGNED IN" : "LOCAL ACCESS"));
    if (state.sessionToken && state.user) {
      menuHeader.append(node("strong", "fp-text-mono", safeString(state.user.username, "User")));
    } else {
      menuHeader.append(node("strong", "fp-text-mono", "Not signed in"));
    }
    menu.append(menuHeader);
    if (state.authNotice) {
      const notice = node("div", "fp-alert fp-alert--warning");
      const noticeIcon = node("span", "fp-alert__icon");
      noticeIcon.append(icon("", [["path", { d: "M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" }]]));
      const noticeContent = node("div", "fp-alert__content");
      noticeContent.append(node("p", "", state.authNotice));
      notice.append(noticeIcon, noticeContent);
      menu.append(notice);
    }
    menu.append(node("div", "fp-dropdown__divider"));
    if (state.sessionToken) {
      const profile = menuButton("View profile", "profile-view");
      const loggingOut = state.busyAction === "logout";
      const logoutButton = menuButton(loggingOut ? "Logging out\u2026" : "Log out", "logout");
      logoutButton.classList.add("fp-dropdown__item--danger");
      setAttributes(logoutButton, { disabled: loggingOut ? "" : null });
      menu.append(profile, logoutButton);
    } else {
      menu.append(menuButton("Log in", "open-login"), menuButton("Sign up", "open-signup"));
    }
    profileMenuRendered.open = true;
    profileMenuRendered.hasContent = true;
    if (!profileMenuRendered.element) {
      menu.classList.add("blp-enter");
      profileMenuRendered.element = menu;
    }
  }

  function menuButton(label, action) {
    const button = node("button", "fp-dropdown__item", label);
    setAttributes(button, { type: "button", role: "menuitem", "data-action": action });
    return button;
  }

  function modalIdentity(modal) {
    if (!modal) {
      return "";
    }
    if (modal.kind === "secret") {
      return String(modal.secret || "");
    }
    if (modal.kind === "key-limits") {
      return `${modal.workspaceName || ""}::${modal.keyId ?? ""}`;
    }
    if (modal.kind === "workspace-limits") {
      return String(modal.workspaceName || "");
    }
    return "";
  }

  function renderModal() {
    const root = elements.modalRoot;
    document.body.classList.toggle("modal-open", Boolean(state.modal));
    if (!state.modal) {
      // Closing: trigger exit animation and keep node mounted for BLP_ANIM_DURATION.
      root.setAttribute("aria-hidden", "true");
      if (modalRendered.kind) {
        modalRendered.kind = null;
        modalRendered.identity = "";
        const panel = root.querySelector(".fp-modal-backdrop");
        if (panel) {
          panel.classList.remove("is-open");
          panel.classList.remove("blp-enter");
          panel.classList.add("blp-exit");
          window.setTimeout(() => {
            if (state.modal) {
              // Reopened during exit; cancel.
              panel.classList.remove("blp-exit");
              return;
            }
            clear(root);
            root.hidden = true;
          }, BLP_ANIM_DURATION);
        } else {
          clear(root);
          root.hidden = true;
        }
      } else {
        clear(root);
        root.hidden = true;
      }
      return;
    }
    root.hidden = false;
    root.setAttribute("aria-hidden", "false");
    // Decide whether to rebuild the modal content.
    const modal = state.modal;
    const sameKind = modalRendered.kind === modal.kind;
    const sameIdentity = modalRendered.identity === modalIdentity(modal);
    if (!(sameKind && sameIdentity)) {
      clear(root);
      const backdrop = node("div", "fp-modal-backdrop is-open");
      const panel = node("section", "fp-modal");
      setAttributes(panel, { role: "dialog", "aria-modal": "true", "aria-labelledby": "modal-title" });
      // BLP TILE: no chrome. Dismissal = backdrop click + Escape +
      // a content-level action (the secret modal exposes a "Done" button).
      if (modal.kind === "secret") {
        renderSecretModal(panel);
      } else if (modal.kind === "workspace-limits" || modal.kind === "key-limits") {
        renderLimitsModal(panel);
      } else {
        renderAuthModal(panel, modal.kind);
      }
      backdrop.append(panel);
      root.append(backdrop);
      modalRendered.kind = modal.kind;
      modalRendered.identity = modalIdentity(modal);
      modalRendered.element = backdrop;
      // requestAnimationFrame so the animation starts after the element is in the DOM.
      requestAnimationFrame(() => {
        backdrop.classList.add("blp-enter");
      });
    } else {
      // Same modal, same content identity: update busy state and error in place.
      const panel = root.querySelector(".fp-modal");
      if (panel) {
        // Re-render content for busy/error updates.
        clear(panel);
        if (modal.kind === "secret") {
          renderSecretModal(panel);
        } else if (modal.kind === "workspace-limits" || modal.kind === "key-limits") {
          renderLimitsModal(panel);
        } else {
          renderAuthModal(panel, modal.kind);
        }
      }
    }
  }

  function modalHeader(eyebrow, title, description) {
    const header = node("div", "fp-modal__header");
    const copy = node("div", "fp-stack fp-stack--tight");
    copy.append(
      node("p", "fp-kicker", eyebrow),
      setAttributes(node("h2", "fp-modal__title", title), { id: "modal-title" }),
      node("p", "fp-text-sm fp-text-muted", description),
    );
    header.append(copy);
    return header;
  }

  function renderAuthModal(panel, kind) {
    const isLogin = kind === "login";
    const title = isLogin ? "Log in" : "Create your account";
    const description = isLogin
      ? "Log in with your username and password."
      : "Choose a username and password to create your local account.";
    const body = node("div", "fp-modal__body");
    panel.append(
      modalHeader(isLogin ? "EXISTING ACCOUNT" : "NEW ACCOUNT", title, description),
      body,
    );
    const form = node("form", "fp-stack");
    setAttributes(form, { "data-form": isLogin ? "login" : "signup", novalidate: "" });
    const prefix = isLogin ? "login" : "signup";
    form.append(
      formField(`${prefix}-username`, "Username", "e.g. username", "text", true, 64, null, "username"),
      formField(
        `${prefix}-password`,
        "Password",
        "At least 8 characters",
        "password",
        true,
        256,
        8,
        isLogin ? "current-password" : "new-password",
      ),
    );
    const submit = node("button", "fp-btn fp-btn--primary fp-btn--block", state.modal.busy ? "Working\u2026" : isLogin ? "Log in" : "Sign up");
    setAttributes(submit, { type: "submit", disabled: state.modal.busy ? "" : null });
    form.append(submit);
    if (state.modal.error) {
      form.append(formError(state.modal.error));
    }
    body.append(form);
  }

  function renderSecretModal(panel) {
    const body = node("div", "fp-modal__body");
    const warning = node("div", "fp-alert fp-alert--warning");
    const warningContent = node("div", "fp-alert__content");
    warningContent.append(
      node("div", "fp-alert__title", "Returned only once"),
      node("p", "", "The server will not return this plaintext key again. This browser keeps a local copy so you can copy it again from the workspace."),
    );
    warning.append(warningContent);
    const secret = node("pre", "fp-code-block");
    secret.append(node("code", "", state.modal.secret));
    setAttributes(secret, { tabindex: "0", "aria-label": "New inference API key" });
    body.append(warning, secret);
    const footer = node("div", "fp-modal__footer");
    footer.append(actionButton("Copy key", "copy-secret", "fp-btn fp-btn--primary"), actionButton("I saved it", "close-modal", "fp-btn fp-btn--ghost"));
    panel.append(modalHeader("SAVE THIS KEY", state.modal.title, state.modal.description), body, footer);
  }

  function renderLimitsModal(panel) {
    const isKey = state.modal.kind === "key-limits";
    const eyebrow = isKey ? "KEY LIMITS" : "WORKSPACE LIMITS";
    const targetLabel = isKey ? state.modal.keyLabel : state.modal.workspaceName;
    const title = isKey ? `Edit limits — ${targetLabel || "Unlabeled key"}` : `Edit workspace limits — ${targetLabel}`;
    const description = "Uncheck a period to leave it unchanged. Check a period and leave the input blank to clear its limit. Check a period and enter a positive integer to set it.";
    const body = node("div", "fp-modal__body");
    panel.append(modalHeader(eyebrow, title, description), body);
    const form = node("form", "fp-stack");
    setAttributes(form, {
      "data-form": isKey ? "edit-key-limits" : "edit-workspace-limits",
      novalidate: "",
    });
    const idPrefix = isKey ? "edit-key-limit" : "edit-ws-limit";
    form.append(limitsField(idPrefix, state.modal.currentLimits));
    const footer = node("div", "fp-modal__footer");
    const cancel = actionButton("Cancel", "close-modal", "fp-btn fp-btn--ghost");
    const submit = node("button", "fp-btn fp-btn--primary", state.modal.busy ? "Saving\u2026" : "Save limits");
    setAttributes(submit, { type: "submit", disabled: state.modal.busy ? "" : null });
    footer.append(cancel, submit);
    form.append(footer);
    if (state.modal.error) {
      form.append(formError(state.modal.error));
    }
    body.append(form);
  }

  function openAuthModal(kind) {
    state.profileOpen = false;
    state.authNotice = "";
    state.modal = { kind, busy: false, error: null };
    render();
    window.setTimeout(() => {
      document.getElementById(`${kind}-username`)?.focus();
    }, 0);
  }

  function openSecretModal(title, description, secret) {
    state.modal = { kind: "secret", title, description, secret };
    render();
  }

  function openWorkspaceLimitsModal(workspaceName) {
    const workspace = state.workspaces.find((entry) => entry.name === workspaceName);
    if (!workspace) {
      return;
    }
    state.profileOpen = false;
    state.modal = {
      kind: "workspace-limits",
      workspaceName,
      currentLimits: normalizeLimits(workspace.limits),
      busy: false,
      error: null,
    };
    render();
  }

  function openKeyLimitsModal(workspaceName, keyId) {
    const keys = Array.isArray(state.workspaceData.keys) ? state.workspaceData.keys : [];
    const numericKeyId = typeof keyId === "number" ? keyId : Number(keyId);
    const key = keys.find((entry) => Number(entry?.id) === numericKeyId);
    if (!key) {
      return;
    }
    state.profileOpen = false;
    state.modal = {
      kind: "key-limits",
      workspaceName,
      keyId: numericKeyId,
      keyLabel: safeString(key.label, "Unlabeled key"),
      currentLimits: normalizeLimits(key.limits),
      busy: false,
      error: null,
    };
    render();
  }

  function closeModal() {
    if (!state.modal) {
      return;
    }
    state.modal = null;
    render();
  }

  async function copySecret(button, plaintext = "") {
    const secret = plaintext || (state.modal?.kind === "secret" ? state.modal.secret : "");
    if (!secret) {
      return;
    }
    const original = button.textContent;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(secret);
      } else {
        const input = node("textarea", "clipboard-fallback", secret);
        setAttributes(input, { readonly: "" });
        document.body.append(input);
        input.select();
        document.execCommand("copy");
        input.remove();
      }
      button.textContent = "Copied";
      window.setTimeout(() => {
        if (button.isConnected) {
          button.textContent = original;
        }
      }, 1800);
    } catch (_error) {
      button.textContent = "Copy failed";
      window.setTimeout(() => {
        if (button.isConnected) {
          button.textContent = original;
        }
      }, 1800);
    }
  }

  async function submitLogin(form) {
    if (!state.modal || state.modal.kind !== "login") {
      return;
    }
    const formData = new FormData(form);
    const username = String(formData.get("login-username") || "").trim();
    const password = String(formData.get("login-password") || "");
    if (!username) {
      state.modal.error = new ApiError("Enter your username to continue.");
      render();
      return;
    }
    if (password.length < 8) {
      state.modal.error = new ApiError("Enter a password with at least 8 characters.");
      render();
      return;
    }
    state.modal.busy = true;
    state.modal.error = null;
    render();
    try {
      const payload = await apiRequest(
        "/v1/account/login",
        { method: "POST", body: JSON.stringify({ username, password }) },
        "",
        false,
      );
      const sessionToken = isObject(payload) && typeof payload.session_token === "string" ? payload.session_token : "";
      if (!sessionToken) {
        throw new ApiError("The server did not return a session token.");
      }
      state.sessionToken = sessionToken;
      storeSession(sessionToken);
      state.authNotice = "";
      state.modal = null;
      state.profileOpen = false;
      state.activeView = "profile";
      applyAccountPayload(payload);
      state.userStatus = "ready";
      render();
    } catch (error) {
      if (state.modal) {
        state.modal.busy = false;
        state.modal.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
        render();
      }
    }
  }

  async function submitSignup(form) {
    if (!state.modal || state.modal.kind !== "signup") {
      return;
    }
    const formData = new FormData(form);
    const username = String(formData.get("signup-username") || "").trim();
    const password = String(formData.get("signup-password") || "");
    if (!username) {
      state.modal.error = new ApiError("Enter a username to continue.");
      render();
      return;
    }
    if (password.length < 8) {
      state.modal.error = new ApiError("Enter a password with at least 8 characters.");
      render();
      return;
    }
    state.modal.busy = true;
    state.modal.error = null;
    render();
    try {
      const payload = await apiRequest(
        "/v1/account/signup",
        { method: "POST", body: JSON.stringify({ username, password }) },
        "",
        false,
      );
      const apiKey = isObject(payload) && typeof payload.api_key === "string" ? payload.api_key : "";
      const sessionToken = isObject(payload) && typeof payload.session_token === "string" ? payload.session_token : "";
      if (!apiKey) {
        throw new ApiError("The server did not return an API key.");
      }
      if (!sessionToken) {
        throw new ApiError("The server did not return a session token.");
      }
      state.sessionToken = sessionToken;
      storeSession(sessionToken);
      const workspace = isObject(payload) ? payload.workspace : null;
      state.currentWorkspaceName = typeof workspace === "string"
        ? workspace
        : safeString(isObject(workspace) ? workspace.name : "", "");
      state.activeView = "profile";
      state.profileOpen = false;
      state.userStatus = "idle";
      openSecretModal(
        "Your inference API key",
        "This key is for inference clients (curl, Anthropic SDK). Store it somewhere safe - it is shown once.",
        apiKey,
      );
      cacheCreatedInferenceKey(state.currentWorkspaceName, apiKey, new Set());
      loadAccount();
    } catch (error) {
      if (state.modal) {
        state.modal.busy = false;
        state.modal.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
        render();
      }
    }
  }

  async function submitPassword(form) {
    const formData = new FormData(form);
    const currentPassword = String(formData.get("current_password") || "");
    const newPassword = String(formData.get("new_password") || "");
    const confirmPassword = String(formData.get("confirm_password") || "");
    if (currentPassword.length < 8 || newPassword.length < 8 || confirmPassword.length < 8) {
      state.passwordFormError = new ApiError("All password fields must contain at least 8 characters.");
      render();
      return;
    }
    if (newPassword !== confirmPassword) {
      state.passwordFormError = new ApiError("New password and confirmation do not match.");
      render();
      return;
    }
    state.busyAction = "change-password";
    state.passwordFormError = null;
    render();
    try {
      const payload = await apiRequest(
        "/v1/account/password",
        {
          method: "POST",
          body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
        },
        undefined,
        false,
      );
      if (!isObject(payload) || payload.changed !== true) {
        throw new ApiError("The server did not confirm the password change.");
      }
      state.busyAction = "";
      state.passwordFormError = null;
      showNotice("Password changed.", "success");
    } catch (error) {
      state.busyAction = "";
      state.passwordFormError = error instanceof ApiError && error.status === 401
        ? new ApiError("current password is incorrect", 401)
        : error instanceof ApiError
          ? error
          : new ApiError("server unreachable", 0, true);
      render();
    }
  }

  async function submitWorkspace(form) {
    const formData = new FormData(form);
    const name = String(formData.get("workspace-name") || "").trim();
    if (!name) {
      state.workspaceFormError = new ApiError("Enter a workspace name to continue.");
      render();
      return;
    }
    state.busyAction = "create-workspace";
    state.workspaceFormError = null;
    render();
    try {
      const payload = await apiRequest("/v1/workspaces", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      showNotice("Workspace created.", "success");
      state.busyAction = "";
      await loadAccount();
      const createdName = isObject(payload) ? safeString(payload.name, name) : name;
      state.selectedWorkspaceName = createdName;
      state.workspaceData = {
        status: "idle",
        keysStatus: "idle",
        keys: null,
        keysError: null,
        usageStatus: "idle",
        usage: null,
        usageError: null,
        requestId: state.workspaceData.requestId + 1,
      };
      render();
      loadWorkspaceData();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      state.busyAction = "";
      state.workspaceFormError = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      render();
    }
  }

  async function submitKey(form) {
    const workspaceName = state.selectedWorkspaceName;
    if (!workspaceName) {
      return;
    }
    const formData = new FormData(form);
    const label = String(formData.get("key-label") || "").trim();
    let limits;
    try {
      limits = collectLimitsFromForm(form, "key-limit");
    } catch (error) {
      state.busyAction = "";
      state.keyFormError = new ApiError(error.message);
      render();
      return;
    }
    const knownKeyIds = listedInferenceKeyIds(state.workspaceData.keys);
    state.busyAction = "create-key";
    state.keyFormError = null;
    render();
    try {
      const body = { label };
      if (Object.keys(limits).length > 0) {
        body.limits = limits;
      }
      const payload = await apiRequest(`/v1/workspaces/${encodeURIComponent(workspaceName)}/keys`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const apiKey = isObject(payload) && typeof payload.api_key === "string" ? payload.api_key : "";
      if (!apiKey) {
        throw new ApiError("The server did not return an API key.");
      }
      state.busyAction = "";
      await loadWorkspaceData();
      await cacheCreatedInferenceKey(
        workspaceName,
        apiKey,
        knownKeyIds,
        state.workspaceData.keys,
      );
      openSecretModal(
        "Your new inference API key",
        `This inference key grants access to the ${workspaceName} workspace. Store it somewhere safe - it is shown once.`,
        apiKey,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      state.busyAction = "";
      state.keyFormError = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      render();
    }
  }

  async function revokeKey(button) {
    const keyId = button.dataset.keyId || "";
    const workspaceName = button.dataset.workspaceName || state.selectedWorkspaceName;
    if (!keyId) {
      return;
    }
    const label = button.closest("tr")?.querySelector(".fp-text-mono")?.textContent || "this key";
    if (!window.confirm(`Revoke ${label} from ${workspaceName}? This cannot be undone.`)) {
      return;
    }
    state.busyAction = `revoke-${keyId}`;
    render();
    try {
      await apiRequest(`/v1/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" });
      removeCachedInferenceKey(keyId);
      state.busyAction = "";
      showNotice("Inference API key revoked.", "success");
      await loadWorkspaceData();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      state.busyAction = "";
      state.keyFormError = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
      render();
    }
  }

  async function submitWorkspaceLimits(form) {
    if (!state.modal || state.modal.kind !== "workspace-limits") {
      return;
    }
    let limits;
    try {
      limits = collectLimitsFromForm(form, "edit-ws-limit");
    } catch (error) {
      state.modal.busy = false;
      state.modal.error = new ApiError(error.message);
      render();
      return;
    }
    if (Object.keys(limits).length === 0) {
      state.modal.busy = false;
      state.modal.error = new ApiError("Select at least one limit to change.");
      render();
      return;
    }
    state.modal.busy = true;
    state.modal.error = null;
    render();
    try {
      const payload = await apiRequest(
        `/v1/workspaces/${encodeURIComponent(state.modal.workspaceName)}`,
        {
          method: "PATCH",
          body: JSON.stringify(limits),
        },
      );
      state.modal = null;
      showNotice("Workspace limits updated.", "success");
      if (isObject(payload) && typeof payload.name === "string") {
        state.workspaces = state.workspaces.map((entry) =>
          entry.name === payload.name
            ? { ...entry, limits: normalizeLimits(payload.limits) }
            : entry
        );
      }
      render();
    } catch (error) {
      if (state.modal) {
        state.modal.busy = false;
        state.modal.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
        render();
      }
    }
  }

  async function submitKeyLimits(form) {
    if (!state.modal || state.modal.kind !== "key-limits") {
      return;
    }
    let limits;
    try {
      limits = collectLimitsFromForm(form, "edit-key-limit");
    } catch (error) {
      state.modal.busy = false;
      state.modal.error = new ApiError(error.message);
      render();
      return;
    }
    if (Object.keys(limits).length === 0) {
      state.modal.busy = false;
      state.modal.error = new ApiError("Select at least one limit to change.");
      render();
      return;
    }
    state.modal.busy = true;
    state.modal.error = null;
    render();
    try {
      const payload = await apiRequest(
        `/v1/workspaces/${encodeURIComponent(state.modal.workspaceName)}/keys/${encodeURIComponent(String(state.modal.keyId))}`,
        {
          method: "PATCH",
          body: JSON.stringify(limits),
        },
      );
      const updatedKeyId = isObject(payload) ? payload.id : null;
      if (Array.isArray(state.workspaceData.keys) && updatedKeyId !== null && updatedKeyId !== undefined) {
        state.workspaceData.keys = state.workspaceData.keys.map((entry) =>
          Number(entry?.id) === Number(updatedKeyId)
            ? { ...entry, limits: normalizeLimits(payload.limits) }
            : entry
        );
      }
      state.modal = null;
      showNotice("Key limits updated.", "success");
      render();
    } catch (error) {
      if (state.modal) {
        state.modal.busy = false;
        state.modal.error = error instanceof ApiError ? error : new ApiError("server unreachable", 0, true);
        render();
      }
    }
  }

  async function logout() {
    if (!state.sessionToken || state.busyAction === "logout") {
      return;
    }
    const sessionToken = state.sessionToken;
    state.busyAction = "logout";
    render();
    try {
      await apiRequest("/v1/account/logout", { method: "POST" }, sessionToken, false);
    } catch (_error) {
    }
    state.sessionToken = "";
    storeSession("");
    state.userStatus = "idle";
    state.user = null;
    state.userError = null;
    state.workspaces = [];
    state.selectedWorkspaceName = "";
    state.currentWorkspaceName = "";
    resetModelDetail();
    state.workspaceData = {
      status: "idle",
      keysStatus: "idle",
      keys: null,
      keysError: null,
      usageStatus: "idle",
      usage: null,
      usageError: null,
      requestId: state.workspaceData.requestId + 1,
    };
    state.workspaceFormError = null;
    state.keyFormError = null;
    state.passwordFormError = null;
    state.busyAction = "";
    state.authNotice = "";
    state.profileOpen = false;
    state.activeView = "models";
    state.modal = null;
    clearAllNotices();
    render();
    showNotice("You are logged out.", "success");
  }

  function switchView(viewName) {
    if (!["models", "workspaces", "status", "live", "profile"].includes(viewName)) {
      return;
    }
    state.activeView = viewName;
    state.profileOpen = false;
    clearAllNotices();
    render();
    if (!state.sessionToken) {
      return;
    }
    if (state.userStatus === "idle") {
      loadAccount().then((payload) => {
        if (payload) {
          loadActiveView();
        }
      });
    } else if (state.userStatus === "ready") {
      loadActiveView();
    }
  }

  function loadActiveView() {
    if (!state.sessionToken || state.userStatus !== "ready") {
      return;
    }
    if (state.activeView === "models") {
      if (state.selectedModelName) {
        loadModelDetail();
      } else {
        loadView("models");
      }
    } else if (state.activeView === "workspaces") {
      loadWorkspaceData();
    } else if (state.activeView === "status") {
      loadView("status");
    } else if (state.activeView === "live") {
      loadView("live");
    }
  }

  function retryAccount() {
    state.userStatus = "idle";
    loadAccount().then((payload) => {
      if (payload) {
        loadActiveView();
      }
    });
  }

  function retryView(viewName) {
    if (viewName === "profile" || viewName === "account") {
      retryAccount();
      return;
    }
    const view = state.views[viewName];
    if (!view) {
      return;
    }
    view.status = "idle";
    view.error = null;
    render();
    loadView(viewName);
  }

  function retryWorkspace() {
    state.workspaceData.status = "idle";
    loadWorkspaceData();
  }

  function applyFirstMountStagger() {
    if (firstMountHandled) {
      return;
    }
    firstMountHandled = true;
    if (!elements.tilingSpace) {
      return;
    }
    const windows = elements.tilingSpace.querySelectorAll(".blp-window");
    windows.forEach((win, idx) => {
      win.style.setProperty("--blp-stagger", `${idx * BLP_STAGGER_STEP}ms`);
      win.classList.add("blp-first-mount");
    });
  }

  function onClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) {
      return;
    }
    if (state.modal && target.classList.contains("fp-modal-backdrop")) {
      closeModal();
      return;
    }
    const actionElement = target.closest("[data-action]");
    if (actionElement) {
      const action = actionElement.dataset.action;
      if (action === "view") {
        switchView(actionElement.dataset.view || "models");
      } else if (action === "toggle-profile") {
        state.profileOpen = !state.profileOpen;
        render();
      } else if (action === "open-login" || action === "open-signup") {
        openAuthModal(action === "open-login" ? "login" : "signup");
      } else if (action === "profile-view") {
        switchView("profile");
      } else if (action === "logout") {
        logout();
      } else if (action === "close-modal") {
        closeModal();
      } else if (action === "copy-secret") {
        copySecret(actionElement);
      } else if (action === "copy-cached-key") {
        copySecret(actionElement, getCachedInferenceKey(actionElement.dataset.keyId || ""));
      } else if (action === "copy-snippet") {
        const ownSnippet = actionElement.closest(".request-example__snippet");
        const code = ownSnippet
          ? ownSnippet.querySelector(".request-example__code")
          : actionElement.closest(".request-example")?.querySelector(".request-example__code");
        copySecret(actionElement, code?.textContent || "");
      } else if (action === "select-model") {
        openModelDetail(actionElement.dataset.modelName || "");
      } else if (action === "back-models") {
        resetModelDetail();
        render();
      } else if (action === "retry-model-detail") {
        loadModelDetail();
      } else if (action === "retry-view") {
        retryView(actionElement.dataset.view || state.activeView);
      } else if (action === "retry-account" || action === "retry-profile") {
        retryView("account");
      } else if (action === "retry-workspace") {
        retryWorkspace();
      } else if (action === "select-workspace") {
        const workspaceName = actionElement.dataset.workspaceName || "";
        if (workspaceName && workspaceName !== state.selectedWorkspaceName) {
          state.selectedWorkspaceName = workspaceName;
          state.workspaceData = {
            status: "idle",
            keysStatus: "idle",
            keys: null,
            keysError: null,
            usageStatus: "idle",
            usage: null,
            usageError: null,
            requestId: state.workspaceData.requestId + 1,
          };
          render();
          loadWorkspaceData();
        }
      } else if (action === "revoke-key") {
        revokeKey(actionElement);
      } else if (action === "edit-workspace-limits") {
        openWorkspaceLimitsModal(actionElement.dataset.workspaceName || state.selectedWorkspaceName);
      } else if (action === "edit-key-limits") {
        const keyId = actionElement.dataset.keyId;
        const numericKeyId = keyId === undefined || keyId === "" ? NaN : Number(keyId);
        if (Number.isFinite(numericKeyId)) {
          openKeyLimitsModal(actionElement.dataset.workspaceName || state.selectedWorkspaceName, numericKeyId);
        }
      }
      return;
    }
    if (state.profileOpen && !target.closest(".profile-anchor")) {
      state.profileOpen = false;
      render();
    }
  }

  function onSubmit(event) {
    const form = event.target instanceof HTMLFormElement ? event.target : null;
    if (!form) {
      return;
    }
    event.preventDefault();
    const formName = form.dataset.form;
    if (formName === "login") {
      submitLogin(form);
    } else if (formName === "signup") {
      submitSignup(form);
    } else if (formName === "change-password") {
      submitPassword(form);
    } else if (formName === "create-workspace") {
      submitWorkspace(form);
    } else if (formName === "create-key") {
      submitKey(form);
    } else if (formName === "edit-workspace-limits") {
      submitWorkspaceLimits(form);
    } else if (formName === "edit-key-limits") {
      submitKeyLimits(form);
    }
  }

  function onKeyDown(event) {
    if (event.key !== "Escape") {
      return;
    }
    if (state.modal) {
      closeModal();
    } else if (state.profileOpen) {
      state.profileOpen = false;
      render();
    } else if (state.activeView === "models" && state.selectedModelName) {
      resetModelDetail();
      render();
    }
  }

  function renderLive() {
    const view = state.views.live;
    const wrapper = node("div", "fp-stack");
    wrapper.append(
      pageHeader(
        "OBSERVABILITY",
        "Live activity",
        "Real-time engine status, in-flight inference, and per-model call counts. Refreshes every 5 seconds while this view is open.",
        retryButton("retry-view", "Refresh"),
      ),
    );

    const hasData = isObject(view.data);
    if (!hasData) {
      if (view.status === "loading" || view.status === "idle") {
        wrapper.append(loadingState("Loading live activity"));
        return wrapper;
      }
      if (view.status === "error") {
        wrapper.append(errorState(view.error, retryButton("retry-view")));
        return wrapper;
      }
    }

    if (view.status === "error" && view.error) {
      const banner = node("div", "fp-alert fp-alert--danger");
      const bannerIcon = node("span", "fp-alert__icon");
      bannerIcon.append(icon("", [["path", { d: "M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" }]]));
      const bannerContent = node("div", "fp-alert__content");
      bannerContent.append(
        node("div", "fp-alert__title", "Live refresh failed"),
        node("p", "", "Showing the last known values."),
        retryButton("retry-view", "Retry now"),
      );
      banner.append(bannerIcon, bannerContent);
      wrapper.append(banner);
    }

    const stack = node("div", "fp-stack");
    stack.append(
      renderLiveEngineCard(view),
      renderLiveInflightCard(view),
      renderLiveModelsCard(view),
    );
    wrapper.append(stack);
    return wrapper;
  }

  function renderLiveEngineCard(view) {
    const data = isObject(view.data) ? view.data : {};
    const engineData = isObject(data.engine) ? data.engine : {};
    const card = node("section", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(
      node("p", "fp-kicker", "ENGINE"),
      node("h3", "fp-card__title", "Loaded model"),
      node("p", "fp-text-sm fp-text-muted", "Active engine and the model it currently has in memory."),
    );
    const processBadge = statusBadge(Boolean(engineData.running), "Running", "Stopped");
    setAttributes(processBadge, { "aria-label": engineData.running ? "Engine is running" : "Engine is stopped" });
    heading.append(headingCopy, processBadge);
    card.append(heading);

    const cardBody = node("div", "fp-card__body");
    card.append(cardBody);
    const list = node("dl", "fp-kv");
    const fields = [
      ["Engine", safeString(engineData.engine, "\u2014")],
      ["Model", safeString(engineData.model, "no model loaded")],
      ["Port", safeString(engineData.port, "\u2014")],
      ["Loaded at", formatDate(engineData.loaded_at)],
      ["Uptime", humanizeUptime(engineData.uptime_seconds)],
    ];
    fields.forEach(([label, value]) => {
      list.append(node("dt", "", label));
      list.append(node("dd", "", value));
    });
    cardBody.append(list);
    return card;
  }

  function renderLiveInflightCard(view) {
    const data = isObject(view.data) ? view.data : {};
    const inflight = isObject(data.inflight) ? data.inflight : { count: 0, requests: [] };
    const count = Number(inflight.count) || 0;
    const requests = Array.isArray(inflight.requests) ? inflight.requests : [];

    const card = node("section", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(
      node("p", "fp-kicker", "TRAFFIC"),
      node("h3", "fp-card__title", "In-flight requests"),
      node("p", "fp-text-sm fp-text-muted", "Active inference calls currently being processed right now."),
    );
    const badge = node("span", count > 0 ? "fp-badge fp-badge--accent" : "fp-badge");
    setAttributes(badge, {
      "aria-label": `${count} ${count === 1 ? "request" : "requests"} in flight`,
    });
    badge.append(node("span", "", String(count)));
    heading.append(headingCopy, badge);
    card.append(heading);
    const cardBody = node("div", "fp-card__body fp-stack");
    card.append(cardBody);

    if (!requests.length) {
      cardBody.append(
        emptyState(
          "No requests in flight",
          "Inference is idle right now. New calls will appear here as they arrive.",
        ),
      );
      return card;
    }

    const wrap = node("div", "fp-table-wrap");
    const table = node("table", "fp-table");
    setAttributes(table, { "aria-label": "In-flight inference requests" });
    table.append(node("caption", "fp-sr-only", "In-flight inference requests"));
    const head = node("thead");
    const headRow = node("tr");
    ["User", "Workspace", "Model", "Endpoint", "Elapsed"].forEach((label) => headRow.append(node("th", "", label)));
    head.append(headRow);
    const body = node("tbody");
    requests.forEach((req) => {
      const elapsed = Number(req?.elapsed_seconds);
      const elapsedText = Number.isFinite(elapsed) ? `${elapsed.toFixed(1)}s` : "\u2014";
      const row = node("tr");
      row.append(
        node("td", "fp-text-mono", safeString(req?.user, "\u2014")),
        node("td", "", safeString(req?.workspace, "\u2014")),
        node("td", "fp-text-mono", safeString(req?.model, "\u2014")),
        node("td", "", safeString(req?.endpoint, "\u2014")),
        node("td", "fp-table__num", elapsedText),
      );
      body.append(row);
    });
    table.append(head, body);
    wrap.append(table);
    cardBody.append(wrap);
    return card;
  }

  function renderLiveModelsCard(view) {
    const data = isObject(view.data) ? view.data : {};
    const models = Array.isArray(data.models) ? data.models : [];

    const card = node("section", "blp-window fp-card fp-card--flat");
    const heading = node("div", "fp-card__header");
    const headingCopy = node("div");
    headingCopy.append(
      node("p", "fp-kicker", "CALL TOTALS"),
      node("h3", "fp-card__title", "Model calls"),
      node("p", "fp-text-sm fp-text-muted", "Cumulative inference calls and tokens recorded for each model."),
    );
    heading.append(headingCopy);
    card.append(heading);
    const cardBody = node("div", "fp-card__body fp-stack");
    card.append(cardBody);

    if (!models.length) {
      cardBody.append(node("p", "fp-text-sm fp-text-muted", "No inference calls recorded yet."));
      return card;
    }

    const wrap = node("div", "fp-table-wrap");
    const table = node("table", "fp-table");
    setAttributes(table, { "aria-label": "Model call totals" });
    table.append(node("caption", "fp-sr-only", "Model call totals"));
    const head = node("thead");
    const headRow = node("tr");
    ["Model", "Requests", "Total tokens"].forEach((label) => headRow.append(node("th", "", label)));
    head.append(headRow);
    const body = node("tbody");
    models.forEach((entry) => {
      const row = node("tr");
      row.append(
        node("td", "fp-text-mono", safeString(entry?.model, "\u2014")),
        node("td", "fp-table__num", formatNumber(entry?.requests)),
        node("td", "fp-table__num", formatNumber(entry?.total_tokens)),
      );
      body.append(row);
    });
    table.append(head, body);
    wrap.append(table);
    cardBody.append(wrap);
    return card;
  }

  function humanizeUptime(seconds) {
    if (seconds === null || seconds === undefined) {
      return "\u2014";
    }
    const total = Number(seconds);
    if (!Number.isFinite(total) || total < 0) {
      return "\u2014";
    }
    const totalSecs = Math.floor(total);
    if (totalSecs < 60) {
      return `${totalSecs}s`;
    }
    if (totalSecs < 3600) {
      const minutes = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
    }
    if (totalSecs < 86400) {
      const hours = Math.floor(totalSecs / 3600);
      const minutes = Math.floor((totalSecs % 3600) / 60);
      return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }
    const days = Math.floor(totalSecs / 86400);
    const hours = Math.floor((totalSecs % 86400) / 3600);
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }

  function updateLivePolling() {
    if (state.liveTimer) {
      window.clearInterval(state.liveTimer);
      state.liveTimer = 0;
    }
    const shouldRun = state.activeView === "live"
      && Boolean(state.sessionToken)
      && typeof document !== "undefined"
      && !document.hidden;
    if (shouldRun) {
      state.liveTimer = window.setInterval(() => {
        if (state.activeView === "live" && state.sessionToken && !document.hidden) {
          loadView("live");
        } else {
          updateLivePolling();
        }
      }, 5000);
    }
  }

  function onVisibilityChange() {
    if (document.hidden) {
      updateLivePolling();
      return;
    }
    updateLivePolling();
    if (state.activeView === "live" && state.sessionToken) {
      loadView("live");
    }
  }

  function initialize() {
    document.addEventListener("click", onClick);
    document.addEventListener("submit", onSubmit);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibilityChange);
    render();
    if (migratedLegacyKey) {
      showNotice(SIGN_IN_MIGRATION_NOTICE);
    }
    if (state.sessionToken) {
      loadAccount().then((payload) => {
        if (payload) {
          loadActiveView();
        }
      });
    }
  }

  initialize();
})();
