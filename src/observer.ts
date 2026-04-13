import { Page } from "playwright";
import { PageObservation } from "./types.js";

const boundContexts = new WeakSet<object>();

const OVERLAY_SCRIPT = `
(() => {
  const overlayId = "atlas-agent-overlay";

  function mountOverlay() {
    let root = document.getElementById(overlayId);
    if (!root) {
      root = document.createElement("div");
      root.id = overlayId;
      root.setAttribute("data-atlas-ignore", "true");
      root.setAttribute("aria-hidden", "true");
      root.style.position = "fixed";
      root.style.top = "12px";
      root.style.left = "50%";
      root.style.transform = "translateX(-50%)";
      root.style.zIndex = "2147483647";
      root.style.display = "flex";
      root.style.alignItems = "center";
      root.style.gap = "8px";
      root.style.padding = "8px 10px";
      root.style.borderRadius = "999px";
      root.style.background = "rgba(17, 20, 30, 0.94)";
      root.style.border = "1px solid rgba(255, 255, 255, 0.18)";
      root.style.boxShadow = "0 14px 40px rgba(0, 0, 0, 0.35)";
      root.style.fontFamily = "ui-sans-serif, system-ui, sans-serif";
      root.style.color = "#f4f7fb";
      root.innerHTML = [
        '<span id="atlas-agent-status" style="font-size:12px;opacity:0.82;">Agent active</span>',
        '<button id="atlas-agent-toggle" style="border:none;border-radius:999px;padding:7px 12px;background:#f4c36a;color:#201200;font-weight:700;cursor:pointer;">Takeover</button>',
        '<button id="atlas-agent-cancel" style="border:none;border-radius:999px;padding:7px 12px;background:#f16b7d;color:#28070f;font-weight:700;cursor:pointer;">Cancel</button>',
      ].join("");
      document.documentElement.appendChild(root);
    }

    const state = window.__atlasAgentOverlayState || { mode: "active" };
    const status = root.querySelector("#atlas-agent-status");
    const toggle = root.querySelector("#atlas-agent-toggle");
    const cancel = root.querySelector("#atlas-agent-cancel");

    if (status) {
      status.textContent = state.mode === "takeover" ? "Manual takeover" : "Agent active";
    }

    if (toggle) {
      toggle.textContent = state.mode === "takeover" ? "Resume" : "Takeover";
      toggle.onclick = async () => {
        if (typeof window.__atlasAgentControl !== "function") return;
        if ((window.__atlasAgentOverlayState || {}).mode === "takeover") {
          const note = window.prompt("What changed during takeover?") || "";
          await window.__atlasAgentControl("resume", note);
          window.__atlasAgentOverlayState = { mode: "active" };
        } else {
          await window.__atlasAgentControl("takeover", "");
          window.__atlasAgentOverlayState = { mode: "takeover" };
        }
        mountOverlay();
      };
    }

    if (cancel) {
      cancel.onclick = async () => {
        if (typeof window.__atlasAgentControl === "function") {
          await window.__atlasAgentControl("cancel", "");
        }
      };
    }
  }

  window.__atlasAgentMountOverlay = mountOverlay;
  mountOverlay();
  document.addEventListener("readystatechange", mountOverlay);
})();
`;

export async function installOverlay(page: Page): Promise<void> {
  const context = page.context();
  if (!boundContexts.has(context)) {
    await context.exposeBinding("__atlasAgentControl", async (source, action: string, note: string) => {
      const sourcePage = source.page;
      const handler = (sourcePage as Page & { __atlasControlHandler?: (action: string, note: string) => Promise<void> }).__atlasControlHandler;
      if (handler) {
        await handler(action, note);
      }
    });

    await context.addInitScript(OVERLAY_SCRIPT);
    boundContexts.add(context);
  }

  await page.evaluate(OVERLAY_SCRIPT).catch(() => {
    return undefined;
  });
}

export async function syncOverlay(page: Page, mode: "active" | "takeover"): Promise<void> {
  await page
    .evaluate((overlayMode) => {
      (window as Window & { __atlasAgentOverlayState?: { mode: "active" | "takeover" }; __atlasAgentMountOverlay?: () => void }).__atlasAgentOverlayState = {
        mode: overlayMode,
      };
      (window as Window & { __atlasAgentMountOverlay?: () => void }).__atlasAgentMountOverlay?.();
    }, mode)
    .catch(() => {
      return undefined;
    });
}

export async function observePage(page: Page): Promise<PageObservation> {
  return page.evaluate(() => {
    document.querySelectorAll("[data-atlas-target-id]").forEach((element) => {
      element.removeAttribute("data-atlas-target-id");
    });

    const all = Array.from(document.querySelectorAll<HTMLElement>("a, button, input, textarea, select, [role='button'], [tabindex]"));
    const elements = all
      .filter((element) => {
        if (element.closest("[data-atlas-ignore='true']")) {
          return false;
        }
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      })
      .slice(0, 40)
      .map((element, index) => {
        const id = `atlas-el-${index + 1}`;
        element.setAttribute("data-atlas-target-id", id);
        const ariaLabel = element.getAttribute("aria-label") || "";
        const labels = "labels" in element ? Array.from((element as HTMLInputElement).labels || []).map((label) => label.textContent || "").join(" ") : "";
        const text = (element.innerText || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 160);
        return {
          id,
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || "",
          text,
          label: [ariaLabel, labels].filter(Boolean).join(" ").trim().slice(0, 120),
          placeholder: element.getAttribute("placeholder") || "",
          type: element.getAttribute("type") || "",
          href: element.getAttribute("href") || "",
          value: "value" in element ? String((element as HTMLInputElement).value || "").slice(0, 80) : "",
          disabled: "disabled" in element ? Boolean((element as HTMLInputElement).disabled) : false,
        };
      });

    const clonedBody = document.body?.cloneNode(true) as HTMLElement | null;
    clonedBody?.querySelectorAll("[data-atlas-ignore='true']").forEach((element) => element.remove());

    const bodyText = (clonedBody?.innerText || document.body?.innerText || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2500);

    return {
      url: location.href,
      title: document.title,
      textExcerpt: bodyText,
      visibleElements: elements,
    };
  });
}
