const settings = globalThis.EagleSettings;
const saveState = document.querySelector("#saveState");
let saveTimer = null;
const STITCH_PRESETS = {
  compact: { stitchGap: 0, stitchPadding: 0, stitchBackground: "transparent", stitchRadius: 0 },
  card: { stitchGap: 24, stitchPadding: 32, stitchBackground: "#f5f6fa", stitchRadius: 12 },
  dark: { stitchGap: 24, stitchPadding: 32, stitchBackground: "#15171c", stitchRadius: 12 }
};
const STITCH_STYLE_FIELDS = new Set(["stitchGap", "stitchPadding", "stitchBackground", "stitchRadius"]);

function setSaveState(label, state = "") {
  saveState.className = `save-state ${state}`.trim();
  saveState.lastChild.textContent = label;
}

function applyTheme(values) {
  const dark = values.themeMode === "dark"
    || (values.themeMode === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.motion = values.motionMode;
}

function valueForInput(input, values) {
  const value = values[input.dataset.setting];
  if (input.type === "checkbox") input.checked = Boolean(value);
  else input.value = String(value);
}

function updateOutputs() {
  document.querySelector('output[for="jpegQuality"]').textContent = document.querySelector("#jpegQuality").value;
  document.querySelector('output[for="completedRetentionSeconds"]').textContent = `${document.querySelector("#completedRetentionSeconds").value} 秒`;
  document.querySelector('output[for="stitchGap"]').textContent = `${document.querySelector("#stitchGap").value} px`;
  document.querySelector('output[for="stitchPadding"]').textContent = `${document.querySelector("#stitchPadding").value} px`;
  document.querySelector('output[for="stitchRadius"]').textContent = `${document.querySelector("#stitchRadius").value} px`;
  document.querySelector('output[for="collectorGridColumns"]').textContent = `${document.querySelector("#collectorGridColumns").value} 列`;
  document.querySelector('output[for="clipHistoryLimit"]').textContent = `${document.querySelector("#clipHistoryLimit").value} 条`;
  document.querySelector('output[for="clipHistoryMaxMegabytes"]').textContent = `${document.querySelector("#clipHistoryMaxMegabytes").value} MB`;
  const retentionDays = Number(document.querySelector("#clipHistoryRetentionDays").value);
  document.querySelector('output[for="clipHistoryRetentionDays"]').textContent = retentionDays ? `${retentionDays} 天` : "永久";
  document.querySelector("#stitchCustomWidthRow").hidden = document.querySelector("#stitchWidth").value !== "custom";
  document.querySelector("#stitchSplitHeightRow").hidden = document.querySelector("#stitchOverflow").value !== "split";
  const shareBackgroundValue = document.querySelector("#shareBackground").value;
  document.querySelector("#shareBackgroundColorRow").hidden = shareBackgroundValue !== "solid";
  document.querySelector("#shareBackgroundColor").disabled = shareBackgroundValue !== "solid";
  document.querySelector("#shareTransparentJpegNote").hidden = shareBackgroundValue !== "transparent";
}

function populate(values) {
  document.querySelectorAll("[data-setting]").forEach((input) => valueForInput(input, values));
  updateOutputs();
  applyTheme(values);
}

function inputValue(input) {
  if (input.type === "checkbox") return input.checked;
  if (input.type === "number" || input.type === "range") return Number(input.value);
  return input.value;
}

async function saveInput(input) {
  setSaveState("正在保存…", "saving");
  try {
    const key = input.dataset.setting;
    const patch = { [key]: inputValue(input) };
    if (key === "stitchPreset" && STITCH_PRESETS[input.value]) {
      Object.assign(patch, STITCH_PRESETS[input.value]);
    } else if (STITCH_STYLE_FIELDS.has(key)) {
      patch.stitchPreset = "custom";
    }
    const values = await settings.update(patch);
    populate(values);
    setSaveState("已保存", "saved");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => setSaveState("设置会自动保存"), 1600);
  } catch (error) {
    setSaveState("保存失败", "error");
    console.error(error);
  }
}

document.querySelectorAll("[data-setting]").forEach((input) => {
  const eventName = input.type === "range" ? "input" : "change";
  input.addEventListener(eventName, () => {
    updateOutputs();
    if (input.type === "range") {
      clearTimeout(input.__saveTimer);
      input.__saveTimer = setTimeout(() => saveInput(input), 180);
    } else {
      saveInput(input);
    }
  });
});

document.querySelector("#testConnection").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const detail = document.querySelector("#connectionDetail");
  button.disabled = true;
  button.textContent = "检测中…";
  detail.textContent = `正在连接本机端口 ${settings.get().eaglePort}…`;
  try {
    const response = await chrome.runtime.sendMessage({ type: "CHECK_EAGLE" });
    if (!response?.ok) throw new Error(response?.error || "无法连接 Eagle");
    detail.textContent = `连接成功 · Eagle ${response.version || "已启动"} · 端口 ${settings.get().eaglePort}`;
    button.textContent = "连接正常";
    button.classList.add("success");
  } catch (error) {
    detail.textContent = error.message || String(error);
    button.textContent = "重新测试";
    button.classList.add("error");
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#resetSettings").addEventListener("click", async () => {
  if (!confirm("确定恢复全部默认设置吗？这不会删除 Eagle 中的素材。")) return;
  populate(await settings.reset());
  setSaveState("已恢复默认", "saved");
});

function formatBytes(bytes) {
  if (!bytes) return "0 MB";
  const megabytes = bytes / 1024 / 1024;
  return megabytes < 1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${megabytes.toFixed(1)} MB`;
}

async function refreshHistoryUsage() {
  const target = document.querySelector("#historyUsage");
  if (!target) return;
  try {
    const { count, bytes } = await globalThis.EagleHistoryDB.stats();
    target.textContent = count
      ? `已记录 ${count} 条 · 占用 ${formatBytes(bytes)}`
      : "还没有任何记录。";
  } catch (_error) {
    target.textContent = "无法读取历史用量。";
  }
}

document.querySelector("#clearHistory").addEventListener("click", async (event) => {
  // 只清插件侧的索引，Eagle 中的素材不受影响（沿用 DISMISS_JOB 的语义）。
  if (!confirm("确定清空全部剪藏历史吗？这只会删除插件内的记录，不会删除 Eagle 中的素材。")) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await globalThis.EagleHistoryDB.clearAll();
    setSaveState("历史已清空", "saved");
  } catch (error) {
    setSaveState("清空失败", "error");
    console.error(error);
  } finally {
    button.disabled = false;
    refreshHistoryUsage();
  }
});

refreshHistoryUsage();

const sectionObserver = new IntersectionObserver((entries) => {
  const visible = entries
    .filter((entry) => entry.isIntersecting)
    .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
  if (!visible) return;
  document.querySelectorAll(".sidebar a").forEach((link) => {
    link.classList.toggle("is-active", link.hash === `#${visible.target.id}`);
  });
}, { rootMargin: "-18% 0px -65%", threshold: [0, 0.2, 0.6] });
document.querySelectorAll(".settings-section").forEach((section) => sectionObserver.observe(section));

settings.ready.then(populate);
settings.subscribe(populate);
