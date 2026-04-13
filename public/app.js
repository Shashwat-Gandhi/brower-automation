const taskForm = document.getElementById("task-form");
const goalInput = document.getElementById("goal");
const startTabSelect = document.getElementById("start-tab");
const refreshTabsBtn = document.getElementById("refresh-tabs");
const taskList = document.getElementById("task-list");
const refreshBtn = document.getElementById("refresh");
const connectionEl = document.getElementById("connection");
const configModel = document.getElementById("config-model");
const configKey = document.getElementById("config-key");

const emptyState = document.getElementById("empty-state");
const taskView = document.getElementById("task-view");
const taskTitle = document.getElementById("task-title");
const taskStatus = document.getElementById("task-status");
const taskTitleMeta = document.getElementById("task-title-meta");
const taskUrl = document.getElementById("task-url");
const taskId = document.getElementById("task-id");
const pendingBox = document.getElementById("pending-box");
const messagesEl = document.getElementById("messages");
const planEl = document.getElementById("plan");
const logsEl = document.getElementById("logs");
const liveStatus = document.getElementById("live-status");
const liveShot = document.getElementById("live-shot");
const latestShot = document.getElementById("latest-shot");
const latestShotLink = document.getElementById("latest-shot-link");

const replyForm = document.getElementById("reply-form");
const replyText = document.getElementById("reply-text");
const takeoverStart = document.getElementById("takeover-start");
const takeoverEnd = document.getElementById("takeover-end");
const cancelTask = document.getElementById("cancel-task");

let tasks = [];
let openTabs = [];
let selectedTaskId = null;
let pollTimer = null;
let liveStream = null;

function setConnection(text) {
  connectionEl.textContent = text;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(body || `Request failed (${response.status})`);
  }

  const type = response.headers.get("content-type") || "";
  return type.includes("application/json") ? response.json() : null;
}

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderTaskList() {
  taskList.innerHTML = "";

  tasks
    .slice()
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .forEach((task) => {
      const button = document.createElement("button");
      button.className = `task-card${task.id === selectedTaskId ? " active" : ""}`;
      button.innerHTML = `
        <div class="task-card-top">
          <strong>${escapeHtml(task.goal)}</strong>
          <span>${task.status}</span>
        </div>
        <div class="task-card-bottom">
          <span>${new Date(task.updatedAt).toLocaleTimeString()}</span>
          <span>${task.messages.length} msgs</span>
        </div>
      `;
      button.addEventListener("click", () => {
        selectedTaskId = task.id;
        renderTaskList();
        renderTask(task);
      });
      taskList.appendChild(button);
    });
}

function renderOpenTabs() {
  startTabSelect.innerHTML = '<option value="">Open a fresh task tab</option>';

  openTabs.forEach((tab) => {
    const option = document.createElement("option");
    option.value = tab.id;
    option.textContent = `${tab.title} — ${tab.url}`;
    startTabSelect.appendChild(option);
  });
}

function renderMessages(task) {
  messagesEl.innerHTML = "";
  task.messages.slice(-80).forEach((message) => {
    const bubble = document.createElement("div");
    bubble.className = `message ${message.role}`;
    bubble.innerHTML = `
      <div class="message-role">${message.role === "assistant" ? "Atlas" : message.role === "user" ? "You" : "System"}</div>
      <div class="message-text">${escapeHtml(message.text)}</div>
      <div class="message-time">${new Date(message.at).toLocaleTimeString()}</div>
    `;
    messagesEl.appendChild(bubble);
  });
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderPlan(task) {
  planEl.innerHTML = "";
  task.plan.forEach((item) => {
    const row = document.createElement("div");
    row.className = `plan-item ${item.status}`;
    row.innerHTML = `<span class="plan-dot"></span><div>${escapeHtml(item.text)}</div>`;
    planEl.appendChild(row);
  });
}

function renderLogs(task) {
  logsEl.innerHTML = "";
  task.logs.slice(-120).forEach((log) => {
    const line = document.createElement("div");
    line.className = `log-line ${log.level}`;
    line.textContent = `${new Date(log.at).toLocaleTimeString()}  ${log.message}`;
    logsEl.appendChild(line);
  });
}

function renderScreenshot(task) {
  const latest = task.checkpoints[task.checkpoints.length - 1];
  if (!latest || !latest.screenshotPath) {
    latestShot.removeAttribute("src");
    latestShotLink.removeAttribute("href");
    return;
  }

  const fileName = latest.screenshotPath.split("/").pop();
  const href = `/artifacts/${task.id}/${fileName}`;
  latestShot.src = href;
  latestShotLink.href = href;
  taskUrl.textContent = latest.url;
  taskTitleMeta.textContent = latest.title || "Untitled page";
}

function renderPending(task) {
  if (!task.currentInput) {
    pendingBox.classList.add("hidden");
    pendingBox.innerHTML = "";
    return;
  }

  pendingBox.classList.remove("hidden");
  pendingBox.innerHTML = `
    <div class="pending-label">Agent paused for input</div>
    <div class="pending-text">${escapeHtml(task.currentInput.prompt)}</div>
  `;
}

function renderTask(task) {
  if (!task) {
    emptyState.classList.remove("hidden");
    taskView.classList.add("hidden");
    taskTitle.textContent = "Select a run";
    taskStatus.textContent = "No task";
    return;
  }

  emptyState.classList.add("hidden");
  taskView.classList.remove("hidden");

  taskTitle.textContent = task.goal;
  taskStatus.textContent = task.status;
  taskId.textContent = task.id;
  taskTitleMeta.textContent = task.latestTitle || "";
  taskUrl.textContent = task.latestUrl || "";

  renderPending(task);
  renderMessages(task);
  renderPlan(task);
  renderLogs(task);
  renderScreenshot(task);
  attachLiveStream(task.id);

  takeoverStart.disabled = !["RUNNING", "WAITING_FOR_INPUT", "RESUMING"].includes(task.status);
  takeoverEnd.disabled = task.status !== "TAKEOVER";
  cancelTask.disabled = ["SUCCEEDED", "FAILED", "CANCELLED"].includes(task.status);
}

function closeLiveStream() {
  if (liveStream) {
    liveStream.close();
    liveStream = null;
  }
}

function attachLiveStream(taskIdValue) {
  closeLiveStream();

  liveStatus.textContent = "Connecting to live stream…";
  liveShot.removeAttribute("src");

  liveStream = new EventSource(`/tasks/${taskIdValue}/live/stream`);
  liveStream.addEventListener("frame", (event) => {
    const payload = JSON.parse(event.data);
    liveShot.src = `data:${payload.mimeType};base64,${payload.base64}`;
    liveStatus.textContent = `Live stream · ${new Date(payload.at).toLocaleTimeString()}`;
  });
  liveStream.onerror = () => {
    liveStatus.textContent = "Live stream unavailable. Showing saved screenshots below.";
  };
}

async function refreshTasks() {
  try {
    setConnection("Syncing");
    tasks = await api("/tasks");
    renderTaskList();

    if (!selectedTaskId && tasks.length) {
      selectedTaskId = tasks[0].id;
    }

    const selected = tasks.find((task) => task.id === selectedTaskId);
    renderTask(selected);
    setConnection("Live");
  } catch (error) {
    console.error(error);
    setConnection("Offline");
  }
}

async function loadConfig() {
  try {
    const config = await api("/config");
    configModel.textContent = `Model: ${config.model} · Browser: ${config.browserMode}`;
    configKey.textContent = config.hasOpenAIKey ? "API key loaded" : "API key missing";
    configKey.className = `pill ${config.hasOpenAIKey ? "" : "muted"}`;
    refreshTabsBtn.disabled = config.browserMode !== "cdp";
    startTabSelect.disabled = config.browserMode !== "cdp";
  } catch (error) {
    console.error(error);
  }
}

async function refreshOpenTabs() {
  try {
    openTabs = await api("/browser/tabs");
    renderOpenTabs();
  } catch (error) {
    console.error(error);
  }
}

taskForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const goal = goalInput.value.trim();
  if (!goal) {
    return;
  }

  await api("/tasks", {
    method: "POST",
    body: JSON.stringify({
      goal,
      startTabId: startTabSelect.value || undefined,
    }),
  });

  goalInput.value = "";
  startTabSelect.value = "";
  await refreshTasks();
});

replyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const task = tasks.find((entry) => entry.id === selectedTaskId);
  const text = replyText.value.trim();
  if (!task || !text) {
    return;
  }

  await api(`/tasks/${task.id}/respond`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });

  replyText.value = "";
  await refreshTasks();
});

takeoverStart.addEventListener("click", async () => {
  const task = tasks.find((entry) => entry.id === selectedTaskId);
  if (!task) {
    return;
  }

  await api(`/tasks/${task.id}/takeover/start`, { method: "POST" });
  await refreshTasks();
});

takeoverEnd.addEventListener("click", async () => {
  const task = tasks.find((entry) => entry.id === selectedTaskId);
  if (!task) {
    return;
  }

  const note = window.prompt("What changed during takeover?") || "";
  await api(`/tasks/${task.id}/takeover/end`, {
    method: "POST",
    body: JSON.stringify({ note }),
  });
  await refreshTasks();
});

cancelTask.addEventListener("click", async () => {
  const task = tasks.find((entry) => entry.id === selectedTaskId);
  if (!task) {
    return;
  }

  await api(`/tasks/${task.id}/cancel`, { method: "POST" });
  await refreshTasks();
});

document.querySelectorAll("[data-goal]").forEach((button) => {
  button.addEventListener("click", async () => {
    const goal = button.getAttribute("data-goal");
    if (!goal) {
      return;
    }

    goalInput.value = goal;
    await api("/tasks", {
      method: "POST",
      body: JSON.stringify({ goal, startTabId: startTabSelect.value || undefined }),
    });
    await refreshTasks();
  });
});

refreshBtn.addEventListener("click", refreshTasks);
refreshTabsBtn.addEventListener("click", refreshOpenTabs);

window.addEventListener("beforeunload", () => {
  if (pollTimer) {
    window.clearInterval(pollTimer);
  }
  closeLiveStream();
});

async function init() {
  await loadConfig();
  await refreshOpenTabs();
  await refreshTasks();
  pollTimer = window.setInterval(refreshTasks, 2500);
}

init().catch((error) => {
  console.error(error);
  setConnection("Offline");
});
