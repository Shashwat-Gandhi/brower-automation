import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Browser, BrowserContext, Locator, Page, chromium } from "playwright";
import { RuntimeConfig } from "./config.js";
import { OpenAIAgentPlanner } from "./llm.js";
import { observePage, installOverlay, syncOverlay } from "./observer.js";
import { shouldPauseForConfirmation, validateUrl } from "./policy.js";
import { TaskStore } from "./store.js";
import { ActionTrace, AgentAction, BrowserTabSummary, PageObservation, TaskRecord } from "./types.js";

const MAX_AGENT_STEPS = 80;

interface BrowserSession {
  browser?: Browser;
  context: BrowserContext;
  page: Page;
  currentPage: Page;
  taskPages: Set<Page>;
  label: string;
}

interface LiveFrame {
  mimeType: string;
  base64: string;
  at: string;
}

export class AgentEngine {
  private readonly planner: OpenAIAgentPlanner;
  private readonly liveFrames = new Map<string, LiveFrame>();
  private readonly liveSubscribers = new Map<string, Set<(frame: LiveFrame) => void>>();

  constructor(
    private readonly store: TaskStore,
    private readonly config: RuntimeConfig,
  ) {
    this.planner = new OpenAIAgentPlanner(config);
  }

  run(taskId: string): void {
    void this.execute(taskId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "Unhandled execution error.";
      this.store.fail(taskId, message);
      this.store.log(taskId, "error", message);
    });
  }

  getLiveFrame(taskId: string): LiveFrame | undefined {
    return this.liveFrames.get(taskId);
  }

  subscribeToLiveFrames(taskId: string, listener: (frame: LiveFrame) => void): () => void {
    const listeners = this.liveSubscribers.get(taskId) ?? new Set<(frame: LiveFrame) => void>();
    listeners.add(listener);
    this.liveSubscribers.set(taskId, listeners);

    const existing = this.liveFrames.get(taskId);
    if (existing) {
      listener(existing);
    }

    return () => {
      const active = this.liveSubscribers.get(taskId);
      if (!active) {
        return;
      }
      active.delete(listener);
      if (active.size === 0) {
        this.liveSubscribers.delete(taskId);
      }
    };
  }

  async listOpenTabs(): Promise<BrowserTabSummary[]> {
    if (this.config.browserMode !== "cdp") {
      return [];
    }

    const browser = await chromium.connectOverCDP(this.config.cdpUrl);

    try {
      const tabs: BrowserTabSummary[] = [];

      for (const [contextIndex, context] of browser.contexts().entries()) {
        for (const [pageIndex, page] of context.pages().entries()) {
          const url = page.url();
          if (!url || url.startsWith("devtools://") || url === "about:blank") {
            continue;
          }

          tabs.push({
            id: `${contextIndex}:${pageIndex}`,
            title: (await page.title().catch(() => "")) || "Untitled tab",
            url,
          });
        }
      }

      return tabs;
    } finally {
      await browser.close().catch(() => undefined);
    }
  }

  private async execute(taskId: string): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) {
      return;
    }

    this.store.setStatus(taskId, "PLANNING");
    this.store.appendMessage(taskId, "assistant", "I’m starting a fresh browser session and mapping out the first steps.");

    let session: BrowserSession | undefined;

    try {
      session = await this.openBrowserSession(taskId, task.startTabId);
      await this.initializePageTracking(taskId, session);
      this.store.log(taskId, "info", `Attached to ${session.label}.`);
      this.store.setStatus(taskId, "RUNNING");

      for (let stepNumber = 0; stepNumber < MAX_AGENT_STEPS; stepNumber += 1) {
        const current = this.store.get(taskId);
        if (!current) {
          break;
        }

        if (current.status === "CANCELLED") {
          this.store.log(taskId, "warn", "Task cancelled by user.");
          break;
        }

        const page = await this.reconcileActivePage(taskId, session);
        if (!page.isClosed()) {
          await syncOverlay(page, current.status === "TAKEOVER" ? "takeover" : "active");
        }

        if (current.status === "TAKEOVER") {
          this.store.log(taskId, "warn", "Waiting for manual takeover to finish.");
          await this.store.waitForResume(taskId);
          this.store.setStatus(taskId, "RESUMING");
          this.store.appendMessage(taskId, "assistant", "I’m resuming from the page state after your takeover changes.");
          this.store.setStatus(taskId, "RUNNING");
          continue;
        }

        const observation = await this.captureObservation(taskId, page, `cycle-${stepNumber + 1}`);
        const loopAlert = this.detectLoop(current.actionHistory);
        this.store.setLoopAlert(taskId, loopAlert);
        const planningTask = this.store.get(taskId);
        if (!planningTask) {
          break;
        }
        const decision = await this.planner.decide(planningTask, observation);

        this.store.setPlan(taskId, decision.plan);
        this.store.setMemory(taskId, decision.memory ?? {});
        this.store.appendMessage(taskId, "assistant", decision.message);
        this.store.log(taskId, "info", `Agent action: ${decision.action.type}`);

        await this.pauseForThinkTime(page);

        const outcome = await this.runAction(taskId, page, current, observation, decision.action);
        if (outcome === "done") {
          break;
        }
      }

      const latest = this.store.get(taskId);
      if (latest && latest.status === "RUNNING") {
        this.store.fail(taskId, `Stopped after ${MAX_AGENT_STEPS} agent turns without completing the task.`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown execution error.";
      this.store.fail(taskId, message);
      this.store.log(taskId, "error", message);
    } finally {
      await this.closeBrowserSession(taskId, session);
    }
  }

  private async openBrowserSession(taskId: string, startTabId?: string): Promise<BrowserSession> {
    const commonContextOptions = {
      viewport: { width: 1440, height: 980 },
    } as const;

    if (this.config.browserMode === "cdp") {
      const browser = await chromium.connectOverCDP(this.config.cdpUrl);
      const defaultContext = browser.contexts()[0] ?? (await browser.newContext(commonContextOptions));
      const selectedPage = startTabId ? await this.resolveCdpPage(browser, startTabId) : undefined;
      const page = selectedPage ?? (await defaultContext.newPage());
      const context = page.context();
      await page.bringToFront().catch(() => undefined);
      return {
        browser,
        context,
        page,
        currentPage: page,
        taskPages: new Set([page]),
        label: startTabId
          ? `Chrome via CDP attached to tab ${startTabId} (${this.config.cdpUrl})`
          : `Chrome via CDP in a fresh tab (${this.config.cdpUrl})`,
      };
    }

    if (this.config.browserMode === "chrome") {
      const context = await chromium.launchPersistentContext(this.config.userDataDir, {
        ...commonContextOptions,
        channel: "chrome",
        headless: this.config.headless,
        slowMo: this.config.slowMo,
      });
      const page = context.pages()[0] ?? (await context.newPage());
      await page.bringToFront().catch(() => undefined);
      return {
        context,
        page,
        currentPage: page,
        taskPages: new Set([page]),
        label: `Google Chrome profile at ${this.config.userDataDir}`,
      };
    }

    const browser = await chromium.launch({
      headless: this.config.headless,
      slowMo: this.config.slowMo,
    });
    const context = await browser.newContext(commonContextOptions);
    const page = await context.newPage();
    await page.bringToFront().catch(() => undefined);
    return {
      browser,
      context,
      page,
      currentPage: page,
      taskPages: new Set([page]),
      label: "Playwright Chromium",
    };
  }

  private async resolveCdpPage(browser: Browser, tabId: string): Promise<Page | undefined> {
    const [contextPart, pagePart] = tabId.split(":");
    const contextIndex = Number(contextPart);
    const pageIndex = Number(pagePart);
    const context = browser.contexts()[contextIndex];
    if (!context) {
      return undefined;
    }

    return context.pages()[pageIndex];
  }

  private async closeBrowserSession(taskId: string, session: BrowserSession | undefined): Promise<void> {
    if (!session) {
      return;
    }

    this.liveFrames.delete(taskId);
    this.liveSubscribers.delete(taskId);

    if (this.config.keepOpen && ["chrome", "chromium"].includes(this.config.browserMode)) {
      this.store.log(taskId, "info", "Leaving the browser window open for inspection because keepOpen is enabled.");
      return;
    }

    if (this.config.keepOpen && this.config.browserMode === "cdp") {
      this.store.log(taskId, "info", "Leaving the Chrome window running; only the CDP session will disconnect.");
      if (session.browser) {
        await session.browser.close().catch(() => undefined);
      }
      return;
    }

    await session.context.close().catch(() => undefined);
    if (session.browser) {
      await session.browser.close().catch(() => undefined);
    }
  }

  private async initializePageTracking(taskId: string, session: BrowserSession): Promise<void> {
    await this.registerTaskPage(taskId, session, session.page, "initial task tab");

    session.context.on("page", (newPage) => {
      void this.maybeTrackNewPage(taskId, session, newPage);
    });
  }

  private async maybeTrackNewPage(taskId: string, session: BrowserSession, newPage: Page): Promise<void> {
    try {
      const opener = await newPage.opener();
      if (opener && session.taskPages.has(opener)) {
        session.taskPages.add(newPage);
        session.currentPage = newPage;
        await this.registerTaskPage(taskId, session, newPage, "task-opened child tab");
        this.store.setContinuationMessage(
          taskId,
          "A new tab was opened from the current task tab. Continue in that new tab instead of returning to earlier pages unless the new tab is clearly irrelevant.",
        );
        this.store.log(taskId, "info", `Adopted a new task tab: ${await this.describePage(newPage)}.`);
      }
    } catch {
      return;
    }
  }

  private async registerTaskPage(taskId: string, session: BrowserSession, page: Page, reason: string): Promise<void> {
    session.taskPages.add(page);
    session.currentPage = page;
    (page as Page & { __atlasControlHandler?: (action: string, note: string) => Promise<void> }).__atlasControlHandler = async (
      action,
      note,
    ) => {
      session.currentPage = page;
      await this.handleOverlayAction(taskId, action, note);
    };

    await installOverlay(page).catch(() => undefined);
    await this.startLiveView(taskId, session, page).catch(() => undefined);
    await page.bringToFront().catch(() => undefined);
    this.store.log(taskId, "info", `Tracking ${reason}: ${await this.describePage(page)}.`);
  }

  private async reconcileActivePage(taskId: string, session: BrowserSession): Promise<Page> {
    const openTaskPages = Array.from(session.taskPages).filter((page) => !page.isClosed());
    if (openTaskPages.length === 0) {
      throw new Error("All tracked task tabs were closed.");
    }

    for (const page of openTaskPages) {
      const visible = await page
        .evaluate(() => document.visibilityState === "visible")
        .catch(() => false);
      if (visible) {
        session.currentPage = page;
        return page;
      }
    }

    if (!session.currentPage.isClosed() && openTaskPages.includes(session.currentPage)) {
      return session.currentPage;
    }

    const fallback = openTaskPages[openTaskPages.length - 1];
    session.currentPage = fallback;
    this.store.log(taskId, "warn", `Rebound to the latest tracked task tab: ${await this.describePage(fallback)}.`);
    return fallback;
  }

  private async runAction(
    taskId: string,
    page: Page,
    task: TaskRecord,
    observation: PageObservation,
    action: AgentAction,
  ): Promise<"continue" | "done"> {
    const urlBefore = page.url();

    switch (action.type) {
      case "navigate": {
        const validation = validateUrl(action.url);
        if (!validation.ok) {
          throw new Error(validation.reason);
        }
        await this.pauseForAction(page);
        await page.goto(action.url, { waitUntil: "domcontentloaded" });
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Navigate to ${action.url}`,
        });
        await this.captureObservation(taskId, page, "navigate");
        return "continue";
      }
      case "click": {
        const target = observation.visibleElements.find((element) => element.id === action.targetId);
        if (!target) {
          throw new Error(`The target ${action.targetId} is no longer available.`);
        }

        const locator = this.locatorFor(action.targetId, page);
        const actionableBeforeConfirmation = await this.isLocatorActionable(locator);
        if (!actionableBeforeConfirmation) {
          this.store.log(
            taskId,
            "warn",
            `Target ${action.targetId} is no longer actionable (hidden, detached, or disabled). Refreshing the page map before replanning.`,
          );
          await this.captureObservation(taskId, page, "click-target-stale");
          return "continue";
        }

        const confirmationPrompt = shouldPauseForConfirmation(action, [target.text, target.label].filter(Boolean).join(" "));
        if (confirmationPrompt) {
          const request = this.store.requestInput(taskId, confirmationPrompt, "confirmation");
          this.store.log(taskId, "warn", `Awaiting confirmation for risky click on ${target.id}.`);
          const response = await this.store.waitForInput(taskId);
          this.store.clearInput(taskId);
          if (response.text.trim().toLowerCase() !== "yes") {
            this.store.setStatus(taskId, "RUNNING");
            this.store.appendMessage(taskId, "assistant", "I paused that click and will re-evaluate using your reply.");
            return "continue";
          }
          this.store.log(taskId, "info", `Confirmation received for request ${request.id}.`);
        }

        const actionableAfterConfirmation = await this.isLocatorActionable(locator);
        if (!actionableAfterConfirmation) {
          this.store.log(taskId, "warn", `Target ${action.targetId} changed while waiting for confirmation. Replanning from current page.`);
          await this.captureObservation(taskId, page, "click-target-changed");
          return "continue";
        }

        try {
          await this.clickNaturally(taskId, page, locator, target.id);
        } catch (error) {
          if (!this.isStaleTargetError(error)) {
            throw error;
          }

          this.store.log(
            taskId,
            "warn",
            `Could not click ${action.targetId} because it became stale or non-visible during interaction. Replanning from updated DOM state.`,
          );
          await this.captureObservation(taskId, page, "click-target-replan");
          return "continue";
        }

        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Click ${target.text || target.label || target.id}`,
        });
        await this.captureObservation(taskId, page, "click");
        return "continue";
      }
      case "type": {
        await this.typeNaturally(taskId, page, this.locatorFor(action.targetId, page), action.text);
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Type into ${action.targetId}`,
        });
        await this.captureObservation(taskId, page, action.secret ? "type-secret" : "type");
        return "continue";
      }
      case "press": {
        await this.pauseForAction(page);
        await page.keyboard.press(action.key);
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Press ${action.key}`,
        });
        await this.captureObservation(taskId, page, "press");
        return "continue";
      }
      case "select": {
        const locator = this.locatorFor(action.targetId, page);
        await this.pauseForAction(page);
        await this.withRetries(taskId, `select ${action.targetId}`, async () => {
          await locator.selectOption({ label: action.value }).catch(async () => {
            await locator.selectOption(action.value);
          });
        });
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Select ${action.value}`,
        });
        await this.captureObservation(taskId, page, "select");
        return "continue";
      }
      case "wait": {
        await page.waitForTimeout(Math.min(Math.max(action.ms, 300), 15000));
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Wait ${action.ms}ms`,
        });
        await this.captureObservation(taskId, page, "wait");
        return "continue";
      }
      case "scroll": {
        await this.scrollNaturally(page, action.direction, action.amount);
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Scroll ${action.direction}`,
        });
        await this.captureObservation(taskId, page, "scroll");
        return "continue";
      }
      case "request_input": {
        this.store.requestInput(task.id, action.prompt, action.field, action.sensitive);
        this.recordAction(taskId, page, {
          actionType: action.type,
          urlBefore,
          note: action.reason ?? `Request input for ${action.field}`,
        });
        this.store.log(taskId, "info", `Awaiting user input for ${action.field}.`);
        await this.store.waitForInput(taskId);
        this.store.clearInput(taskId);
        this.store.setStatus(taskId, "RUNNING");
        this.store.setContinuationMessage(taskId, "The user just provided information. Continue from the current page and use that information instead of restarting the workflow.");
        return "continue";
      }
      case "finish": {
        this.store.appendMessage(taskId, "assistant", action.summary);
        this.store.setStatus(taskId, "SUCCEEDED");
        this.store.log(taskId, "info", "Task completed successfully.");
        return "done";
      }
      case "fail": {
        throw new Error(action.error);
      }
      default: {
        throw new Error(`Unsupported action type: ${(action as AgentAction).type}`);
      }
    }
  }

  private locatorFor(targetId: string, page: Page) {
    return page.locator(`[data-atlas-target-id="${targetId}"]`).first();
  }

  private async describePage(page: Page): Promise<string> {
    const title = await page.title().catch(() => "");
    const url = page.url();
    return `${title || "Untitled"} (${url || "about:blank"})`;
  }

  private isNavigationRaceError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return (
      message.includes("execution context was destroyed") ||
      message.includes("most likely because of a navigation") ||
      message.includes("cannot find context with specified id")
    );
  }

  private async waitForPageToSettle(page: Page): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(250);
  }

  private async startLiveView(taskId: string, session: BrowserSession, page: Page): Promise<void> {
    const screencastState = page as Page & { __atlasScreencastStarted?: boolean };
    if (screencastState.__atlasScreencastStarted) {
      return;
    }

    screencastState.__atlasScreencastStarted = true;
    await page.screencast.start({
      size: { width: 1024, height: 640 },
      quality: 70,
      onFrame: ({ data }) => {
        if (session.currentPage !== page) {
          return;
        }

        const frame: LiveFrame = {
          mimeType: "image/jpeg",
          base64: data.toString("base64"),
          at: new Date().toISOString(),
        };
        this.liveFrames.set(taskId, frame);
        const listeners = this.liveSubscribers.get(taskId);
        listeners?.forEach((listener) => listener(frame));
      },
    });

    await page.screencast.showActions({
      duration: 700,
      position: "top-right",
      fontSize: 18,
    }).catch(() => undefined);
  }

  private recordAction(
    taskId: string,
    page: Page,
    details: {
      actionType: AgentAction["type"];
      urlBefore: string;
      note: string;
    },
  ): void {
    const trace: ActionTrace = {
      at: new Date().toISOString(),
      actionType: details.actionType,
      urlBefore: details.urlBefore,
      urlAfter: page.url(),
      pageTitle: this.store.get(taskId)?.latestTitle ?? "",
      note: details.note,
    };

    this.store.addActionTrace(taskId, trace);
    this.store.setContinuationMessage(taskId, undefined);
  }

  private detectLoop(history: ActionTrace[]): string | undefined {
    const recent = history.slice(-6);
    if (recent.length < 4) {
      return undefined;
    }

    const normalize = (url: string): string => {
      try {
        const parsed = new URL(url);
        parsed.hash = "";
        parsed.search = "";
        return `${parsed.origin}${parsed.pathname}`;
      } catch {
        return url;
      }
    };

    const repeated = recent.slice(-3);
    const repeatedSignature = repeated.map((item) => `${item.actionType}:${normalize(item.urlAfter)}`);
    if (new Set(repeatedSignature).size === 1) {
      return `Recent actions repeated the same transition three times (${repeatedSignature[0]}). Continue from the current page and choose a different strategy.`;
    }

    const lastFour = recent.slice(-4).map((item) => normalize(item.urlAfter));
    if (new Set(lastFour).size === 2 && lastFour[0] === lastFour[2] && lastFour[1] === lastFour[3]) {
      return `Recent actions are bouncing between two pages (${lastFour[0]} and ${lastFour[1]}). Stop restarting the flow and continue from the current page instead.`;
    }

    return undefined;
  }

  private randomBetween(min: number, max: number): number {
    if (max <= min) {
      return Math.max(0, min);
    }
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  private async pauseForAction(page: Page): Promise<void> {
    await page.waitForTimeout(this.randomBetween(this.config.actionDelayMinMs, this.config.actionDelayMaxMs));
  }

  private async pauseForThinkTime(page: Page): Promise<void> {
    await page.waitForTimeout(this.randomBetween(this.config.thinkDelayMinMs, this.config.thinkDelayMaxMs));
  }

  private async withRetries(taskId: string, label: string, fn: () => Promise<void>): Promise<void> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.config.maxActionRetries; attempt += 1) {
      try {
        await fn();
        return;
      } catch (error) {
        lastError = error;
        if (attempt === this.config.maxActionRetries) {
          break;
        }
        const backoff = this.randomBetween(350, 900) * (attempt + 1);
        this.store.log(taskId, "warn", `Retrying ${label} after a short pause (${attempt + 1}/${this.config.maxActionRetries + 1}).`);
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(`Failed to ${label}.`);
  }

  private isPointerBlockedError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const text = error.message.toLowerCase();
    return text.includes("intercepts pointer events") || text.includes("another element would receive the click");
  }

  private isStaleTargetError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const text = error.message.toLowerCase();
    return (
      text.includes("element is not visible") ||
      text.includes("waiting for element to be visible") ||
      text.includes("not attached to the dom") ||
      text.includes("strict mode violation") ||
      text.includes("no node found for selector")
    );
  }

  private async isLocatorActionable(locator: Locator): Promise<boolean> {
    const count = await locator.count().catch(() => 0);
    if (!count) {
      return false;
    }

    const visible = await locator.isVisible().catch(() => false);
    if (!visible) {
      return false;
    }

    const enabled = await locator.isEnabled().catch(() => true);
    return enabled;
  }

  private async withInteractionRecovery(taskId: string, page: Page, label: string, fn: () => Promise<void>): Promise<void> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.config.maxActionRetries; attempt += 1) {
      try {
        await fn();
        return;
      } catch (error) {
        lastError = error;

        if (this.isStaleTargetError(error)) {
          break;
        }

        if (this.isPointerBlockedError(error)) {
          this.store.log(taskId, "warn", `A page overlay or dialog blocked ${label}. Trying to dismiss it before retrying.`);
          await this.dismissTransientBlockers(page);
        }

        if (attempt === this.config.maxActionRetries) {
          break;
        }

        const backoff = this.randomBetween(350, 900) * (attempt + 1);
        this.store.log(taskId, "warn", `Retrying ${label} after a short pause (${attempt + 1}/${this.config.maxActionRetries + 1}).`);
        await page.waitForTimeout(backoff);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(`Failed to ${label}.`);
  }

  private async dismissTransientBlockers(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(this.randomBetween(120, 260));

    const dismissSelectors = [
      "[aria-label*='close' i]",
      "[aria-label*='dismiss' i]",
      "[data-dismiss]",
      ".modal-backdrop",
      ".overlay",
      ".backdrop",
      "[role='dialog'] [aria-label*='close' i]",
      "[role='dialog'] button",
      "[role='dialog'] [role='button']",
    ];

    for (const selector of dismissSelectors) {
      const locator = page.locator(selector).filter({ hasNot: page.locator("[data-atlas-ignore='true']") }).first();
      const count = await locator.count().catch(() => 0);
      if (!count) {
        continue;
      }

      const visible = await locator.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }

      await locator.click({ timeout: 1500 }).catch(() => undefined);
      await page.waitForTimeout(this.randomBetween(100, 220));
    }

    await page
      .evaluate(() => {
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>(
            "[role='dialog'], .modal, .overlay, .backdrop, [class*='overlay'], [class*='backdrop']",
          ),
        );

        for (const element of candidates) {
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          if (style.display === "none" || style.visibility === "hidden" || rect.width < 20 || rect.height < 20) {
            continue;
          }

          if (element.getAttribute("data-atlas-ignore") === "true" || element.closest("[data-atlas-ignore='true']")) {
            continue;
          }

          element.click();
        }
      })
      .catch(() => undefined);

    await page.waitForTimeout(this.randomBetween(120, 260));
  }

  private async moveMouseToLocator(page: Page, locator: Locator): Promise<void> {
    const box = await locator.boundingBox();
    if (!box) {
      return;
    }

    const targetX = box.x + box.width / 2 + this.randomBetween(-6, 6);
    const targetY = box.y + box.height / 2 + this.randomBetween(-4, 4);
    const startX = this.randomBetween(40, 220);
    const startY = this.randomBetween(40, 180);

    await page.mouse.move(startX, startY);
    await page.mouse.move(targetX, targetY, { steps: this.randomBetween(12, 28) });
    await page.waitForTimeout(this.randomBetween(40, 160));
  }

  private async clickNaturally(taskId: string, page: Page, locator: Locator, targetId: string): Promise<void> {
    await this.withInteractionRecovery(taskId, page, `click ${targetId}`, async () => {
      await locator.scrollIntoViewIfNeeded();
      await this.pauseForAction(page);
      await this.moveMouseToLocator(page, locator);
      await locator.click({
        timeout: 15000,
        delay: this.randomBetween(35, 120),
      });
      await page.waitForTimeout(this.randomBetween(80, 260));
    });
  }

  private async typeNaturally(taskId: string, page: Page, locator: Locator, text: string): Promise<void> {
    await this.withInteractionRecovery(taskId, page, "type into input", async () => {
      await locator.scrollIntoViewIfNeeded();
      await this.pauseForAction(page);
      await this.moveMouseToLocator(page, locator);
      await locator.click({ timeout: 15000, delay: this.randomBetween(25, 80) }).catch(async (error) => {
        if (this.isPointerBlockedError(error)) {
          await this.dismissTransientBlockers(page);
          await locator.focus();
          return;
        }
        throw error;
      });

      const existingValue = await locator.inputValue().catch(() => "");
      if (existingValue) {
        await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await page.waitForTimeout(this.randomBetween(40, 120));
        await page.keyboard.press("Backspace");
        await page.waitForTimeout(this.randomBetween(60, 140));
      }

      for (const char of text) {
        await page.keyboard.type(char, {
          delay: this.randomBetween(this.config.typingDelayMinMs, this.config.typingDelayMaxMs),
        });
        if (Math.random() < 0.08) {
          await page.waitForTimeout(this.randomBetween(70, 180));
        }
      }
    });
  }

  private async scrollNaturally(page: Page, direction: "up" | "down", requestedAmount?: number): Promise<void> {
    const total = Math.abs(requestedAmount ?? this.randomBetween(this.config.scrollStepMinPx, this.config.scrollStepMaxPx));
    let remaining = total;

    while (remaining > 0) {
      const chunk = Math.min(remaining, this.randomBetween(this.config.scrollStepMinPx, this.config.scrollStepMaxPx));
      const delta = direction === "down" ? chunk : -chunk;
      await page.mouse.wheel(0, delta);
      remaining -= chunk;
      await page.waitForTimeout(this.randomBetween(180, 420));
    }
  }

  private async captureObservation(taskId: string, page: Page, label: string): Promise<PageObservation> {
    let observation: PageObservation | undefined;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        observation = await observePage(page);
        break;
      } catch (error) {
        if (!this.isNavigationRaceError(error) || attempt === 2) {
          throw error;
        }

        this.store.log(taskId, "warn", "The page navigated while I was reading it. Waiting for the new page state and retrying.");
        await this.waitForPageToSettle(page);
      }
    }

    if (!observation) {
      throw new Error("Could not capture the page state after navigation.");
    }

    const folder = path.join(process.cwd(), "artifacts", taskId);
    await mkdir(folder, { recursive: true });

    const task = this.store.get(taskId);
    const shotNumber = (task?.checkpoints.length ?? 0) + 1;
    const screenshotPath = path.join(folder, `step-${String(shotNumber).padStart(3, "0")}.png`);

    await this.waitForPageToSettle(page);
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(async (error) => {
      if (!this.isNavigationRaceError(error)) {
        throw error;
      }
      this.store.log(taskId, "warn", "The page navigated while I was taking a screenshot. Retrying once.");
      await this.waitForPageToSettle(page);
      await page.screenshot({ path: screenshotPath, fullPage: true });
    });
    this.store.addCheckpoint(taskId, {
      at: new Date().toISOString(),
      label,
      url: observation.url,
      title: observation.title,
      screenshotPath,
    });

    return observation;
  }

  private async handleOverlayAction(taskId: string, action: string, note: string): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) {
      return;
    }

    if (action === "takeover") {
      this.store.setStatus(taskId, "TAKEOVER");
      this.store.log(taskId, "warn", "Manual takeover started from browser overlay.");
      return;
    }

    if (action === "resume") {
      if (note.trim()) {
        this.store.addResumeNote(taskId, note.trim());
      }
      this.store.setContinuationMessage(
        taskId,
        `The user manually changed the page during takeover${note.trim() ? ` and reported: ${note.trim()}` : ""}. Treat the current page as authoritative and continue from here without restarting unless the current page clearly cannot satisfy the goal.`,
      );
      this.store.resolveResume(taskId);
      return;
    }

    if (action === "cancel") {
      this.store.setStatus(taskId, "CANCELLED");
      this.store.log(taskId, "warn", "Task cancelled from browser overlay.");
    }
  }
}
